import Foundation
import UIKit
import CoreText
import Compression

/// Native port of lib/convert.js: TXT <-> PDF and TXT <-> DOCX conversion
/// inside the workspace. DOCX is read/written as a minimal ZIP package.
enum FileConvert {
    private static let maxDocxEntries = 512
    private static let maxDocxXmlBytes = 10 * 1024 * 1024
    private static let maxDocxEntryBytes = 20 * 1024 * 1024

    static func formatFromPath(_ path: String) -> String {
        let lower = path.lowercased()
        guard let dot = lower.lastIndex(of: ".") else { return "" }
        return String(lower[lower.index(after: dot)...])
    }

    static func convert(
        workspace: Workspace,
        source: Any?,
        destination: Any?,
        overwrite: Bool,
        cancel: CancellationToken?
    ) async throws -> String {
        guard let sourcePath = source as? String, !sourcePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WorkspaceError("file_convert requires a source path.", "invalid_arguments")
        }
        guard let destPath = destination as? String, !destPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WorkspaceError("file_convert requires a destination path.", "invalid_arguments")
        }
        let sourceFormat = formatFromPath(sourcePath)
        let destFormat = formatFromPath(destPath)
        if sourceFormat == "doc" || destFormat == "doc" {
            throw WorkspaceError(
                "Legacy .doc files are not supported. Save the document as .docx or .txt and try again.",
                "unsupported_format"
            )
        }
        let supported: Set<String> = ["txt", "pdf", "docx"]
        if !supported.contains(sourceFormat) {
            throw WorkspaceError(
                "Unsupported source format\(sourceFormat.isEmpty ? "" : " .\(sourceFormat)"). file_convert supports .txt, .pdf, and .docx.",
                "unsupported_format"
            )
        }
        if !supported.contains(destFormat) {
            throw WorkspaceError(
                "Unsupported destination format\(destFormat.isEmpty ? "" : " .\(destFormat)"). file_convert supports .txt, .pdf, and .docx.",
                "unsupported_format"
            )
        }
        if sourceFormat == destFormat {
            throw WorkspaceError(
                "Source and destination are both .\(sourceFormat); file_convert requires different source and destination formats.",
                "invalid_arguments"
            )
        }
        let target = try workspace.resolveForWrite(destPath)
        if target.exists && !overwrite {
            throw WorkspaceError("\(target.rel) already exists. Choose a different path or set overwrite to true.", "already_exists")
        }

        var text: String
        var sourceRel: String
        if sourceFormat == "txt" {
            let read = try workspace.readTextFile(path: sourcePath, maxBytes: Workspace.maxTextBytes)
            sourceRel = read.rel
            text = read.content
        } else {
            let read = try workspace.readBytes(path: sourcePath, maxBytes: Workspace.maxAttachBytes)
            sourceRel = read.rel
            if sourceFormat == "pdf" {
                do {
                    let result = try PDFService.extractTextOnly(data: read.data, cancel: cancel)
                    if result.truncated {
                        throw WorkspaceError(
                            "PDF text extraction was truncated (more than 200 pages or 300,000 characters); conversion refused to avoid data loss.",
                            "file_too_large"
                        )
                    }
                    text = result.text
                } catch let error as PdfError {
                    throw WorkspaceError(error.message, "pdf_invalid")
                }
            } else {
                text = try docxToText(read.data)
            }
        }
        try cancel?.throwIfCancelled()

        let output: Data
        if destFormat == "txt" {
            output = Data(text.utf8)
        } else if destFormat == "pdf" {
            output = textToPdf(text)
        } else {
            output = textToDocx(text)
        }
        _ = try workspace.writeBytes(path: destination, data: output, maxBytes: Workspace.maxAttachBytes, overwrite: overwrite)
        return "Converted \(sourceRel) to \(target.rel) (\(sourceFormat.uppercased()) -> \(destFormat.uppercased()), \(output.count) bytes)."
    }

    // MARK: - CRC32 / ZIP

    private static let crcTable: [UInt32] = {
        var table = [UInt32](repeating: 0, count: 256)
        for i in 0..<256 {
            var c = UInt32(i)
            for _ in 0..<8 {
                c = (c & 1) != 0 ? (0xedb88320 ^ (c >> 1)) : (c >> 1)
            }
            table[i] = c
        }
        return table
    }()

    static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xffffffff
        for byte in data {
            crc = crcTable[Int((crc ^ UInt32(byte)) & 0xff)] ^ (crc >> 8)
        }
        return crc ^ 0xffffffff
    }

    private static func readU16(_ data: Data, _ offset: Int) -> UInt16? {
        guard offset >= 0, offset + 2 <= data.count else { return nil }
        return UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
    }

    private static func readU32(_ data: Data, _ offset: Int) -> UInt32? {
        guard offset >= 0, offset + 4 <= data.count else { return nil }
        return UInt32(data[offset])
            | (UInt32(data[offset + 1]) << 8)
            | (UInt32(data[offset + 2]) << 16)
            | (UInt32(data[offset + 3]) << 24)
    }

    private static func appendU16(_ data: inout Data, _ value: UInt16) {
        data.append(UInt8(value & 0xff))
        data.append(UInt8((value >> 8) & 0xff))
    }

    private static func appendU32(_ data: inout Data, _ value: UInt32) {
        data.append(UInt8(value & 0xff))
        data.append(UInt8((value >> 8) & 0xff))
        data.append(UInt8((value >> 16) & 0xff))
        data.append(UInt8((value >> 24) & 0xff))
    }

    private static func inflateRaw(_ compressed: Data, expectedSize: Int) throws -> Data {
        if compressed.isEmpty { return Data() }
        let capacity = expectedSize > 0 ? expectedSize : maxDocxXmlBytes
        if expectedSize > maxDocxXmlBytes {
            throw WorkspaceError("That .docx document is too large to convert.", "file_too_large")
        }
        var destination = [UInt8](repeating: 0, count: capacity)
        let decoded: Int = compressed.withUnsafeBytes { srcRaw in
            guard let src = srcRaw.bindMemory(to: UInt8.self).baseAddress else { return 0 }
            return destination.withUnsafeMutableBufferPointer { dst in
                guard let dstBase = dst.baseAddress else { return 0 }
                return compression_decode_buffer(
                    dstBase,
                    dst.count,
                    src,
                    compressed.count,
                    nil,
                    COMPRESSION_ZLIB
                )
            }
        }
        if decoded <= 0 {
            throw WorkspaceError("That .docx document could not be decompressed safely.", "invalid_docx")
        }
        let data = Data(destination.prefix(decoded))
        if data.count > maxDocxXmlBytes {
            throw WorkspaceError("That .docx document is too large to convert.", "file_too_large")
        }
        return data
    }

    static func readZipEntry(_ buffer: Data, wantedName: String) throws -> Data {
        if buffer.count < 22 {
            throw WorkspaceError("That .docx file is damaged or not a valid ZIP package.", "invalid_docx")
        }
        var eocd = -1
        let minOffset = max(0, buffer.count - 22 - 0xffff)
        var i = buffer.count - 22
        while i >= minOffset {
            if readU32(buffer, i) == 0x06054b50 {
                eocd = i
                break
            }
            i -= 1
        }
        if eocd == -1 {
            throw WorkspaceError("That .docx file is damaged or not a valid ZIP package.", "invalid_docx")
        }
        guard let totalEntries = readU16(buffer, eocd + 10),
              let cdSize = readU32(buffer, eocd + 12),
              let cdOffset = readU32(buffer, eocd + 16) else {
            throw WorkspaceError("That .docx file is damaged or not a valid ZIP package.", "invalid_docx")
        }
        if totalEntries == 0 || Int(totalEntries) > maxDocxEntries {
            throw WorkspaceError("That .docx file has an unsupported number of entries (\(totalEntries)).", "invalid_docx")
        }
        if Int(cdOffset) + Int(cdSize) > buffer.count {
            throw WorkspaceError("That .docx file has an invalid ZIP directory.", "invalid_docx")
        }
        var pos = Int(cdOffset)
        var found: (flags: UInt16, method: UInt16, crc: UInt32, compSize: Int, uncompSize: Int, localOffset: Int)?
        for _ in 0..<Int(totalEntries) {
            if pos + 46 > buffer.count || readU32(buffer, pos) != 0x02014b50 {
                throw WorkspaceError("That .docx file has an invalid ZIP directory.", "invalid_docx")
            }
            guard let flags = readU16(buffer, pos + 8),
                  let method = readU16(buffer, pos + 10),
                  let crc = readU32(buffer, pos + 16),
                  let compSize = readU32(buffer, pos + 20),
                  let uncompSize = readU32(buffer, pos + 24),
                  let nameLen = readU16(buffer, pos + 28),
                  let extraLen = readU16(buffer, pos + 30),
                  let commentLen = readU16(buffer, pos + 32),
                  let localOffset = readU32(buffer, pos + 42) else {
                throw WorkspaceError("That .docx file has an invalid ZIP directory.", "invalid_docx")
            }
            let entryEnd = pos + 46 + Int(nameLen) + Int(extraLen) + Int(commentLen)
            if entryEnd > buffer.count {
                throw WorkspaceError("That .docx file has an invalid ZIP entry.", "invalid_docx")
            }
            let nameRange = (pos + 46)..<(pos + 46 + Int(nameLen))
            let name = String(data: buffer.subdata(in: nameRange), encoding: .utf8) ?? ""
            if name == wantedName {
                found = (flags, method, crc, Int(compSize), Int(uncompSize), Int(localOffset))
            }
            pos = entryEnd
        }
        guard let entry = found else {
            throw WorkspaceError("That .docx file does not contain \(wantedName).", "invalid_docx")
        }
        if entry.flags & 1 != 0 {
            throw WorkspaceError("Password-protected .docx files are not supported.", "invalid_docx")
        }
        if entry.compSize > maxDocxEntryBytes || entry.uncompSize > maxDocxXmlBytes {
            throw WorkspaceError("That .docx document is too large to convert.", "file_too_large")
        }
        if entry.localOffset + 30 > buffer.count || readU32(buffer, entry.localOffset) != 0x04034b50 {
            throw WorkspaceError("That .docx file has an invalid ZIP entry header.", "invalid_docx")
        }
        guard let localNameLen = readU16(buffer, entry.localOffset + 26),
              let localExtraLen = readU16(buffer, entry.localOffset + 28) else {
            throw WorkspaceError("That .docx file has an invalid ZIP entry header.", "invalid_docx")
        }
        let dataStart = entry.localOffset + 30 + Int(localNameLen) + Int(localExtraLen)
        if dataStart + entry.compSize > buffer.count {
            throw WorkspaceError("That .docx file has a truncated ZIP entry.", "invalid_docx")
        }
        let compressed = buffer.subdata(in: dataStart..<(dataStart + entry.compSize))
        let data: Data
        if entry.method == 0 {
            data = compressed
        } else if entry.method == 8 {
            data = try inflateRaw(compressed, expectedSize: entry.uncompSize)
        } else {
            throw WorkspaceError("That .docx file uses an unsupported ZIP compression method (\(entry.method)).", "invalid_docx")
        }
        if data.count > maxDocxXmlBytes {
            throw WorkspaceError("That .docx document is too large to convert.", "file_too_large")
        }
        if entry.uncompSize != 0 && data.count != entry.uncompSize {
            throw WorkspaceError("That .docx file has an inconsistent ZIP entry size.", "invalid_docx")
        }
        if crc32(data) != entry.crc {
            throw WorkspaceError("That .docx file failed its ZIP checksum.", "invalid_docx")
        }
        return data
    }

    static func makeZip(_ entries: [(name: String, data: Data)]) -> Data {
        let now = Date()
        let calendar = Calendar.current
        let components = calendar.dateComponents([.hour, .minute, .second, .year, .month, .day], from: now)
        let dosTime = UInt16(((components.hour ?? 0) & 0x1f) << 11
            | ((components.minute ?? 0) & 0x3f) << 5
            | ((components.second ?? 0) / 2) & 0x1f)
        let dosDate = UInt16((((components.year ?? 1980) - 1980) & 0x7f) << 9
            | (((components.month ?? 1)) & 0x0f) << 5
            | ((components.day ?? 1) & 0x1f))
        var output = Data()
        var central = Data()
        var offset = 0
        for entry in entries {
            let nameData = Data(entry.name.utf8)
            let raw = entry.data
            let crc = crc32(raw)
            var local = Data()
            appendU32(&local, 0x04034b50)
            appendU16(&local, 20)
            appendU16(&local, 0x0800)
            appendU16(&local, 0) // stored
            appendU16(&local, dosTime)
            appendU16(&local, dosDate)
            appendU32(&local, crc)
            appendU32(&local, UInt32(raw.count))
            appendU32(&local, UInt32(raw.count))
            appendU16(&local, UInt16(nameData.count))
            appendU16(&local, 0)
            output.append(local)
            output.append(nameData)
            output.append(raw)

            var cd = Data()
            appendU32(&cd, 0x02014b50)
            appendU16(&cd, 20)
            appendU16(&cd, 20)
            appendU16(&cd, 0x0800)
            appendU16(&cd, 0) // stored
            appendU16(&cd, dosTime)
            appendU16(&cd, dosDate)
            appendU32(&cd, crc)
            appendU32(&cd, UInt32(raw.count))
            appendU32(&cd, UInt32(raw.count))
            appendU16(&cd, UInt16(nameData.count))
            appendU16(&cd, 0)
            appendU16(&cd, 0)
            appendU16(&cd, 0)
            appendU16(&cd, 0)
            appendU32(&cd, 0)
            appendU32(&cd, UInt32(offset))
            central.append(cd)
            central.append(nameData)
            offset += local.count + nameData.count + raw.count
        }
        let cdOffset = offset
        let cdSize = central.count
        var eocd = Data()
        appendU32(&eocd, 0x06054b50)
        appendU16(&eocd, 0)
        appendU16(&eocd, 0)
        appendU16(&eocd, UInt16(entries.count))
        appendU16(&eocd, UInt16(entries.count))
        appendU32(&eocd, UInt32(cdSize))
        appendU32(&eocd, UInt32(cdOffset))
        appendU16(&eocd, 0)
        output.append(central)
        output.append(eocd)
        return output
    }

    // MARK: - DOCX <-> text

    private final class DocxXMLDelegate: NSObject, XMLParserDelegate {
        var paragraphs: [String] = []
        var current: [String]?
        var inText = false
        var failed = false

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            let local = elementName.split(separator: ":").last.map(String.init) ?? elementName
            if local == "p" {
                current = []
                inText = false
            } else if current != nil {
                if local == "t" {
                    inText = true
                } else if local == "tab" {
                    current?.append("\t")
                } else if local == "br" || local == "cr" {
                    current?.append("\n")
                }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            if current != nil && inText {
                current?.append(string)
            }
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            let local = elementName.split(separator: ":").last.map(String.init) ?? elementName
            if local == "t" {
                inText = false
            } else if local == "p", let paragraph = current {
                paragraphs.append(paragraph.joined())
                current = nil
                inText = false
            }
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }
    }

    static func docxToText(_ buffer: Data) throws -> String {
        let xmlData = try readZipEntry(buffer, wantedName: "word/document.xml")
        guard let xml = String(data: xmlData, encoding: .utf8) else {
            throw WorkspaceError("word/document.xml is not valid UTF-8 text.", "invalid_docx")
        }
        let upperXML = xml.uppercased()
        if upperXML.contains("<!DOCTYPE") || upperXML.contains("<!ENTITY") {
            throw WorkspaceError("That .docx document contains a DTD or entity declaration, which is not supported.", "invalid_docx")
        }
        let delegate = DocxXMLDelegate()
        let parser = XMLParser(data: Data(xml.utf8))
        parser.delegate = delegate
        parser.parse()
        if delegate.failed {
            throw WorkspaceError("That .docx document contains invalid XML.", "invalid_docx")
        }
        var out = delegate.paragraphs.joined(separator: "\n")
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        while out.hasSuffix(" ") || out.hasSuffix("\n") || out.hasSuffix("\t") { out.removeLast() }
        return out
    }

    private static func escapeXML(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }

    static func textToDocx(_ text: String) -> Data {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var lines = normalized.components(separatedBy: "\n")
        if lines.count > 0 && lines.last == "" && normalized.hasSuffix("\n") { lines.removeLast() }
        let paragraphXML = (lines.isEmpty ? [""] : lines).map { line -> String in
            if line.isEmpty { return "<w:p/>" }
            return "<w:p><w:r><w:t xml:space=\"preserve\">\(escapeXML(line))</w:t></w:r></w:p>"
        }.joined()
        let documentXml = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>\(paragraphXML)</w:body></w:document>"
        let contentTypes = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>"
        let rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>"
        return makeZip([
            (name: "[Content_Types].xml", data: Data(contentTypes.utf8)),
            (name: "_rels/.rels", data: Data(rels.utf8)),
            (name: "word/document.xml", data: Data(documentXml.utf8)),
        ])
    }

    // MARK: - TXT -> PDF

    static func textToPdf(_ text: String) -> Data {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let pageWidth: CGFloat = 612 // US Letter
        let pageHeight: CGFloat = 792
        let margin: CGFloat = 54
        let textRect = CGRect(
            x: margin,
            y: margin,
            width: pageWidth - margin * 2,
            height: pageHeight - margin * 2
        )
        let paragraphStyle = NSMutableParagraphStyle()
        paragraphStyle.lineSpacing = 2
        let bodyFont = UIFont(name: "LiberationSans-Regular", size: 11) ?? UIFont.systemFont(ofSize: 11)
        let attributes: [NSAttributedString.Key: Any] = [
            .font: bodyFont,
            .paragraphStyle: paragraphStyle,
        ]
        let attributed = NSAttributedString(
            string: normalized.isEmpty ? " " : normalized,
            attributes: attributes
        )
        let framesetter = CTFramesetterCreateWithAttributedString(attributed)
        let format = UIGraphicsPDFRendererFormat()
        format.documentInfo = [
            kCGPDFContextCreator as String: "isochat",
        ]
        let renderer = UIGraphicsPDFRenderer(
            bounds: CGRect(x: 0, y: 0, width: pageWidth, height: pageHeight),
            format: format
        )
        return renderer.pdfData { context in
            var offset = 0
            let total = attributed.length
            repeat {
                context.beginPage()
                let path = CGPath(rect: textRect, transform: nil)
                let frame = CTFramesetterCreateFrame(
                    framesetter,
                    CFRange(location: offset, length: 0),
                    path,
                    nil
                )
                context.cgContext.textMatrix = .identity
                CTFrameDraw(frame, context.cgContext)
                let visible = CTFrameGetVisibleStringRange(frame)
                if visible.length <= 0 { break }
                offset += visible.length
            } while offset < total
        }
    }
}
