import Foundation
import UIKit
import CoreText
import Compression

/// Native port of lib/convert.js: TXT/PDF/DOCX/XLSX conversion inside the
/// workspace. DOCX and XLSX are read/written as minimal ZIP packages.
enum FileConvert {
    private static let maxZipEntries = 512
    private static let maxZipEntryBytes = 20 * 1024 * 1024
    private static let maxDocxXmlBytes = 10 * 1024 * 1024
    private static let maxXlsxXmlBytes = 20 * 1024 * 1024
    private static let maxXlsxTotalBytes = 64 * 1024 * 1024
    fileprivate static let maxXlsxColumns = 16384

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
    ) throws -> String {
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
        if sourceFormat == "xls" || destFormat == "xls" {
            throw WorkspaceError(
                "Legacy .xls files are not supported. Save the spreadsheet as .xlsx and try again.",
                "unsupported_format"
            )
        }
        let supported: Set<String> = ["txt", "pdf", "docx", "xlsx"]
        if !supported.contains(sourceFormat) {
            throw WorkspaceError(
                "Unsupported source format\(sourceFormat.isEmpty ? "" : " .\(sourceFormat)"). file_convert supports .txt, .pdf, .docx, and .xlsx.",
                "unsupported_format"
            )
        }
        if !supported.contains(destFormat) {
            throw WorkspaceError(
                "Unsupported destination format\(destFormat.isEmpty ? "" : " .\(destFormat)"). file_convert supports .txt, .pdf, .docx, and .xlsx.",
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
            } else if sourceFormat == "docx" {
                text = try docxToText(read.data)
            } else {
                text = try xlsxToText(read.data)
            }
        }
        try cancel?.throwIfCancelled()

        let output: Data
        if destFormat == "txt" {
            output = Data(text.utf8)
        } else if destFormat == "pdf" {
            output = textToPdf(text)
        } else if destFormat == "docx" {
            output = textToDocx(text)
        } else {
            output = textToXlsx(text)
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

    private struct ZipEntry {
        let flags: UInt16
        let method: UInt16
        let crc: UInt32
        let compSize: Int
        let uncompSize: Int
        let localOffset: Int
    }

    private static func zipNoun(_ label: String) -> String {
        label == "xlsx" ? "workbook" : "document"
    }

    private static func inflateRaw(_ compressed: Data, expectedSize: Int, maxXmlBytes: Int, label: String) throws -> Data {
        if compressed.isEmpty { return Data() }
        let noun = zipNoun(label)
        let capacity = expectedSize > 0 ? expectedSize : maxXmlBytes
        if expectedSize > maxXmlBytes {
            throw WorkspaceError("That .\(label) \(noun) is too large to convert.", "file_too_large")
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
            throw WorkspaceError("That .\(label) \(noun) could not be decompressed safely.", "invalid_\(label)")
        }
        let data = Data(destination.prefix(decoded))
        if data.count > maxXmlBytes {
            throw WorkspaceError("That .\(label) \(noun) is too large to convert.", "file_too_large")
        }
        return data
    }

    private static func readZipDirectory(_ buffer: Data, label: String) throws -> [String: ZipEntry] {
        let noun = zipNoun(label)
        let invalidCode = "invalid_\(label)"
        if buffer.count < 22 {
            throw WorkspaceError("That .\(label) file is damaged or not a valid ZIP package.", invalidCode)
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
            throw WorkspaceError("That .\(label) file is damaged or not a valid ZIP package.", invalidCode)
        }
        guard let totalEntries = readU16(buffer, eocd + 10),
              let cdSize = readU32(buffer, eocd + 12),
              let cdOffset = readU32(buffer, eocd + 16) else {
            throw WorkspaceError("That .\(label) file is damaged or not a valid ZIP package.", invalidCode)
        }
        if totalEntries == 0 || Int(totalEntries) > maxZipEntries {
            throw WorkspaceError("That .\(label) \(noun) has an unsupported number of entries (\(totalEntries)).", invalidCode)
        }
        if Int(cdOffset) + Int(cdSize) > buffer.count {
            throw WorkspaceError("That .\(label) file has an invalid ZIP directory.", invalidCode)
        }
        var pos = Int(cdOffset)
        var entries: [String: ZipEntry] = [:]
        for _ in 0..<Int(totalEntries) {
            if pos + 46 > buffer.count || readU32(buffer, pos) != 0x02014b50 {
                throw WorkspaceError("That .\(label) file has an invalid ZIP directory.", invalidCode)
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
                throw WorkspaceError("That .\(label) file has an invalid ZIP directory.", invalidCode)
            }
            let entryEnd = pos + 46 + Int(nameLen) + Int(extraLen) + Int(commentLen)
            if entryEnd > buffer.count {
                throw WorkspaceError("That .\(label) file has an invalid ZIP entry.", invalidCode)
            }
            let nameRange = (pos + 46)..<(pos + 46 + Int(nameLen))
            let name = String(data: buffer.subdata(in: nameRange), encoding: .utf8) ?? ""
            entries[name] = ZipEntry(
                flags: flags,
                method: method,
                crc: crc,
                compSize: Int(compSize),
                uncompSize: Int(uncompSize),
                localOffset: Int(localOffset)
            )
            pos = entryEnd
        }
        return entries
    }

    private static func readZipEntry(
        _ buffer: Data,
        directory: [String: ZipEntry],
        wantedName: String,
        label: String,
        maxXmlBytes: Int
    ) throws -> Data {
        let noun = zipNoun(label)
        let invalidCode = "invalid_\(label)"
        guard let entry = directory[wantedName] else {
            throw WorkspaceError("That .\(label) file does not contain \(wantedName).", invalidCode)
        }
        if entry.flags & 1 != 0 {
            throw WorkspaceError("Password-protected .\(label) files are not supported.", invalidCode)
        }
        if entry.compSize > maxZipEntryBytes || entry.uncompSize > maxXmlBytes {
            throw WorkspaceError("That .\(label) \(noun) is too large to convert.", "file_too_large")
        }
        if entry.localOffset + 30 > buffer.count || readU32(buffer, entry.localOffset) != 0x04034b50 {
            throw WorkspaceError("That .\(label) file has an invalid ZIP entry header.", invalidCode)
        }
        guard let localNameLen = readU16(buffer, entry.localOffset + 26),
              let localExtraLen = readU16(buffer, entry.localOffset + 28) else {
            throw WorkspaceError("That .\(label) file has an invalid ZIP entry header.", invalidCode)
        }
        let dataStart = entry.localOffset + 30 + Int(localNameLen) + Int(localExtraLen)
        if dataStart + entry.compSize > buffer.count {
            throw WorkspaceError("That .\(label) file has a truncated ZIP entry.", invalidCode)
        }
        let compressed = buffer.subdata(in: dataStart..<(dataStart + entry.compSize))
        let data: Data
        if entry.method == 0 {
            data = compressed
        } else if entry.method == 8 {
            data = try inflateRaw(compressed, expectedSize: entry.uncompSize, maxXmlBytes: maxXmlBytes, label: label)
        } else {
            throw WorkspaceError("That .\(label) file uses an unsupported ZIP compression method (\(entry.method)).", invalidCode)
        }
        if data.count > maxXmlBytes {
            throw WorkspaceError("That .\(label) \(noun) is too large to convert.", "file_too_large")
        }
        if entry.uncompSize != 0 && data.count != entry.uncompSize {
            throw WorkspaceError("That .\(label) file has an inconsistent ZIP entry size.", invalidCode)
        }
        if crc32(data) != entry.crc {
            throw WorkspaceError("That .\(label) file failed its ZIP checksum.", invalidCode)
        }
        return data
    }

    static func readZipEntry(_ buffer: Data, wantedName: String) throws -> Data {
        let directory = try readZipDirectory(buffer, label: "docx")
        return try readZipEntry(
            buffer,
            directory: directory,
            wantedName: wantedName,
            label: "docx",
            maxXmlBytes: maxDocxXmlBytes
        )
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

    private static func stripInvalidXMLCharacters(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            let value = scalar.value
            if value == 0x9 || value == 0xa || value == 0xd
                || (value >= 0x20 && value <= 0xd7ff)
                || (value >= 0xe000 && value <= 0xfffd)
                || (value >= 0x10000 && value <= 0x10ffff) {
                out.append(scalar)
            }
        }
        return String(out)
    }

    private static func escapeXML(_ text: String) -> String {
        stripInvalidXMLCharacters(text)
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

    // MARK: - XLSX <-> text

    fileprivate static func localName(_ name: String) -> String {
        name.split(separator: ":").last.map(String.init) ?? name
    }

    fileprivate static func xmlAttribute(_ attributes: [String: String], _ name: String) -> String? {
        if let value = attributes[name] { return value }
        for (key, value) in attributes {
            if let local = key.split(separator: ":").last, String(local) == name { return value }
        }
        return nil
    }

    private static func decodeXML(_ data: Data, label: String, partName: String) throws -> String {
        guard let xml = String(data: data, encoding: .utf8) else {
            throw WorkspaceError("\(partName) is not valid UTF-8 text.", "invalid_\(label)")
        }
        let upperXML = xml.uppercased()
        if upperXML.contains("<!DOCTYPE") || upperXML.contains("<!ENTITY") {
            throw WorkspaceError(
                "That .\(label) \(zipNoun(label)) contains a DTD or entity declaration, which is not supported.",
                "invalid_\(label)"
            )
        }
        return xml
    }

    private static func parseXML(_ xml: String, label: String, delegate: XMLParserDelegate) throws {
        let parser = XMLParser(data: Data(xml.utf8))
        parser.delegate = delegate
        parser.parse()
        if let failing = delegate as? XMLParseFailure, failing.failed {
            throw WorkspaceError("That .\(label) \(zipNoun(label)) contains invalid XML.", "invalid_\(label)")
        }
    }

    private protocol XMLParseFailure: AnyObject {
        var failed: Bool { get }
    }

    private final class SharedStringsXMLDelegate: NSObject, XMLParserDelegate, XMLParseFailure {
        var strings: [String] = []
        var failed = false
        private var current: [String]?
        private var inText = false
        private var phoneticDepth = 0

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            let local = FileConvert.localName(elementName)
            if local == "si" {
                current = []
                inText = false
                phoneticDepth = 0
            } else if current != nil {
                if local == "rPh" {
                    phoneticDepth += 1
                } else if local == "t" && phoneticDepth == 0 {
                    inText = true
                }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            if current != nil && inText {
                current?.append(string)
            }
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            let local = FileConvert.localName(elementName)
            if local == "t" {
                inText = false
            } else if local == "rPh", phoneticDepth > 0 {
                phoneticDepth -= 1
            } else if local == "si", let parts = current {
                strings.append(parts.joined())
                current = nil
                inText = false
                phoneticDepth = 0
            }
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }
    }

    private struct WorkbookSheet {
        let name: String
        let id: String
    }

    private final class WorkbookXMLDelegate: NSObject, XMLParserDelegate, XMLParseFailure {
        var sheets: [WorkbookSheet] = []
        var date1904 = false
        var failed = false

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            let local = FileConvert.localName(elementName)
            if local == "sheet" {
                sheets.append(WorkbookSheet(
                    name: FileConvert.xmlAttribute(attributeDict, "name") ?? "",
                    id: FileConvert.xmlAttribute(attributeDict, "id") ?? ""
                ))
            } else if local == "workbookPr" {
                if let value = FileConvert.xmlAttribute(attributeDict, "date1904"),
                   value == "1" || value.lowercased() == "true" {
                    date1904 = true
                }
            }
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }
    }

    private final class RelationshipsXMLDelegate: NSObject, XMLParserDelegate, XMLParseFailure {
        var relationships: [String: String] = [:]
        var failed = false

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            guard FileConvert.localName(elementName) == "Relationship" else { return }
            guard let id = FileConvert.xmlAttribute(attributeDict, "Id"),
                  let target = FileConvert.xmlAttribute(attributeDict, "Target"),
                  FileConvert.xmlAttribute(attributeDict, "TargetMode") != "External" else { return }
            relationships[id] = target
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }
    }

    private final class StylesXMLDelegate: NSObject, XMLParserDelegate, XMLParseFailure {
        var customFormats: [Int: String] = [:]
        var xfFormatIds: [Int] = []
        var failed = false
        private var stack: [String] = []

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            let local = FileConvert.localName(elementName)
            stack.append(local)
            if local == "numFmt" {
                if let id = Int(FileConvert.xmlAttribute(attributeDict, "numFmtId") ?? ""),
                   let code = FileConvert.xmlAttribute(attributeDict, "formatCode") {
                    customFormats[id] = code
                }
            } else if local == "xf" && stack.contains("cellXfs") {
                let id = Int(FileConvert.xmlAttribute(attributeDict, "numFmtId") ?? "") ?? 0
                xfFormatIds.append(id)
            }
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            if !stack.isEmpty { stack.removeLast() }
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }
    }

    fileprivate static func isDateFormat(_ numFmtId: Int, _ formatCode: String?) -> Bool {
        if (14...22).contains(numFmtId) || (27...36).contains(numFmtId)
            || (45...47).contains(numFmtId) || (50...58).contains(numFmtId) {
            return true
        }
        guard let code = formatCode else { return false }
        var stripped = String.UnicodeScalarView()
        var inQuotes = false
        var escaped = false
        var inBracket = false
        for scalar in code.unicodeScalars {
            let value = scalar.value
            if escaped {
                escaped = false
                continue
            }
            if (value == 92 || value == 95) && !inQuotes && !inBracket {
                escaped = true
                continue
            }
            if value == 34 {
                inQuotes.toggle()
                continue
            }
            if inQuotes { continue }
            if value == 91 {
                inBracket = true
                continue
            }
            if value == 93 {
                inBracket = false
                continue
            }
            if inBracket { continue }
            stripped.append(scalar)
        }
        let lower = String(stripped).lowercased()
        return lower.contains("y") || lower.contains("m") || lower.contains("d")
            || lower.contains("h") || lower.contains("s")
    }

    private static func padNumber(_ value: Int, _ width: Int) -> String {
        var text = String(max(0, value))
        while text.count < width { text = "0" + text }
        return text
    }

    fileprivate static func formatExcelDate(_ serial: Double, date1904: Bool) -> String {
        guard serial.isFinite, serial >= 0, serial < 2958466 else { return String(serial) }
        let totalSeconds = Int((serial * 86400).rounded())
        let dayNumber = totalSeconds / 86400
        let secondsOfDay = totalSeconds % 86400
        let epoch: TimeInterval
        if date1904 {
            epoch = -2082844800
        } else if dayNumber < 60 {
            epoch = -2209075200
        } else {
            epoch = -2209161600
        }
        let date = Date(timeIntervalSince1970: epoch + Double(dayNumber) * 86400 + Double(secondsOfDay))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? TimeZone.current
        let comps = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        let time = "\(padNumber(comps.hour ?? 0, 2)):\(padNumber(comps.minute ?? 0, 2)):\(padNumber(comps.second ?? 0, 2))"
        if serial < 1 { return time }
        let day = "\(padNumber(comps.year ?? 0, 4))-\(padNumber(comps.month ?? 0, 2))-\(padNumber(comps.day ?? 0, 2))"
        return secondsOfDay == 0 ? day : "\(day) \(time)"
    }

    fileprivate static func cellRefColumn(_ ref: String) -> Int? {
        var value = 0
        var sawLetter = false
        for scalar in ref.unicodeScalars {
            let raw = scalar.value
            if (raw >= 65 && raw <= 90) || (raw >= 97 && raw <= 122) {
                sawLetter = true
                let upper = raw >= 97 ? raw - 32 : raw
                value = value * 26 + Int(upper - 64)
                if value > maxXlsxColumns { return maxXlsxColumns }
            } else {
                break
            }
        }
        return sawLetter ? value - 1 : nil
    }

    private struct XlsxCellState {
        let col: Int
        let type: String
        let style: Int
        var value = ""
        var inlineText = ""
        var formula = ""
        var hasValue = false
        var skip = false
    }

    private final class WorksheetXMLDelegate: NSObject, XMLParserDelegate, XMLParseFailure {
        let sharedStrings: [String]
        let dateStyles: [Bool]
        let date1904: Bool
        var failed = false
        private var rowMap: [Int: [Int: String]] = [:]
        private var currentRowIndex = -1
        private var currentRowCells: [Int: String] = [:]
        private var inRow = false
        private var lastCol = -1
        private var currentCell: XlsxCellState?
        private var inValue = false
        private var inFormula = false
        private var inInline = false
        private var inText = false
        private var phoneticDepth = 0

        init(sharedStrings: [String], dateStyles: [Bool], date1904: Bool) {
            self.sharedStrings = sharedStrings
            self.dateStyles = dateStyles
            self.date1904 = date1904
        }

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            let local = FileConvert.localName(elementName)
            if local == "row" {
                let r = Int(FileConvert.xmlAttribute(attributeDict, "r") ?? "") ?? -1
                currentRowIndex = r > 0 ? r - 1 : currentRowIndex + 1
                currentRowCells = [:]
                inRow = true
                lastCol = -1
            } else if local == "c" && inRow {
                var col = lastCol + 1
                if let ref = FileConvert.xmlAttribute(attributeDict, "r"),
                   let parsed = FileConvert.cellRefColumn(ref) {
                    col = parsed
                }
                if col < 0 || col >= FileConvert.maxXlsxColumns {
                    currentCell = XlsxCellState(col: col, type: "n", style: 0, skip: true)
                    return
                }
                lastCol = col
                let type = FileConvert.xmlAttribute(attributeDict, "t") ?? "n"
                let styleValue = Int(FileConvert.xmlAttribute(attributeDict, "s") ?? "") ?? 0
                currentCell = XlsxCellState(col: col, type: type, style: max(0, styleValue))
            } else if let cell = currentCell, !cell.skip {
                if local == "v" {
                    inValue = true
                } else if local == "f" {
                    inFormula = true
                } else if local == "is" {
                    inInline = true
                } else if local == "rPh" && inInline {
                    phoneticDepth += 1
                } else if local == "t" && inInline && phoneticDepth == 0 {
                    inText = true
                }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            guard var cell = currentCell, !cell.skip else { return }
            if inValue {
                cell.value += string
                cell.hasValue = true
            } else if inFormula {
                cell.formula += string
            } else if inText {
                cell.inlineText += string
            }
            currentCell = cell
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            let local = FileConvert.localName(elementName)
            if local == "v" {
                inValue = false
            } else if local == "f" {
                inFormula = false
            } else if local == "t" {
                inText = false
            } else if local == "rPh" && phoneticDepth > 0 {
                phoneticDepth -= 1
            } else if local == "is" {
                inInline = false
                inText = false
                phoneticDepth = 0
            } else if local == "c" {
                if let cell = currentCell, !cell.skip, inRow {
                    let value = resolveCell(cell)
                    if !value.isEmpty { currentRowCells[cell.col] = value }
                }
                currentCell = nil
                inValue = false
                inFormula = false
                inInline = false
                inText = false
                phoneticDepth = 0
            } else if local == "row" {
                if inRow {
                    rowMap[currentRowIndex] = currentRowCells
                    inRow = false
                    currentRowCells = [:]
                }
                currentCell = nil
            }
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            failed = true
        }

        private func sanitizeCellText(_ text: String) -> String {
            text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
                .replacingOccurrences(of: "\t", with: " ")
                .replacingOccurrences(of: "\n", with: " ")
        }

        private func resolveCell(_ cell: XlsxCellState) -> String {
            var out = ""
            let raw = cell.value
            switch cell.type {
            case "s":
                if let index = Int(raw), index >= 0, index < sharedStrings.count {
                    out = sharedStrings[index]
                }
            case "inlineStr":
                out = cell.inlineText
            case "b":
                out = raw == "1" || raw.lowercased() == "true" ? "TRUE" : "FALSE"
            case "str", "e", "d":
                out = raw
            default:
                if cell.hasValue && !raw.isEmpty {
                    if cell.style >= 0, cell.style < dateStyles.count, dateStyles[cell.style],
                       let serial = Double(raw), serial.isFinite {
                        out = FileConvert.formatExcelDate(serial, date1904: date1904)
                    } else {
                        out = raw
                    }
                }
            }
            if out.isEmpty && !cell.formula.isEmpty {
                out = "=" + cell.formula
            }
            return sanitizeCellText(out)
        }

        func rows() -> [String] {
            var output: [String] = []
            for index in rowMap.keys.sorted() {
                let cells = rowMap[index] ?? [:]
                if cells.isEmpty {
                    output.append("")
                    continue
                }
                let maxCol = cells.keys.max() ?? -1
                var values = [String](repeating: "", count: maxCol + 1)
                for (col, value) in cells where col >= 0 && col <= maxCol {
                    values[col] = value
                }
                output.append(values.joined(separator: "\t"))
            }
            while output.last == "" { output.removeLast() }
            return output
        }
    }

    private static func resolveXlsxTarget(_ target: String) -> String {
        let normalized = target.replacingOccurrences(of: "\\", with: "/")
        if normalized.hasPrefix("/") { return String(normalized.dropFirst()) }
        let joined = "xl/" + normalized
        var parts: [String] = []
        for component in joined.split(separator: "/", omittingEmptySubsequences: true) {
            if component == "." {
                continue
            } else if component == ".." {
                if !parts.isEmpty { parts.removeLast() }
            } else {
                parts.append(String(component))
            }
        }
        return parts.joined(separator: "/")
    }

    static func xlsxToText(_ buffer: Data) throws -> String {
        let directory = try readZipDirectory(buffer, label: "xlsx")
        guard directory["xl/workbook.xml"] != nil else {
            throw WorkspaceError("That .xlsx file does not contain xl/workbook.xml.", "invalid_xlsx")
        }
        var totalBytes = 0
        func readPart(_ name: String) throws -> Data {
            let data = try readZipEntry(
                buffer,
                directory: directory,
                wantedName: name,
                label: "xlsx",
                maxXmlBytes: maxXlsxXmlBytes
            )
            totalBytes += data.count
            if totalBytes > maxXlsxTotalBytes {
                throw WorkspaceError("That .xlsx workbook is too large to convert.", "file_too_large")
            }
            return data
        }
        func readOptional(_ name: String) throws -> Data? {
            guard directory[name] != nil else { return nil }
            return try readPart(name)
        }

        let workbookXML = try decodeXML(try readPart("xl/workbook.xml"), label: "xlsx", partName: "xl/workbook.xml")
        let workbookDelegate = WorkbookXMLDelegate()
        try parseXML(workbookXML, label: "xlsx", delegate: workbookDelegate)
        let sheets = workbookDelegate.sheets
        if sheets.isEmpty {
            throw WorkspaceError("That .xlsx workbook contains no worksheets.", "invalid_xlsx")
        }

        let relsXML = try decodeXML(
            try readPart("xl/_rels/workbook.xml.rels"),
            label: "xlsx",
            partName: "xl/_rels/workbook.xml.rels"
        )
        let relsDelegate = RelationshipsXMLDelegate()
        try parseXML(relsXML, label: "xlsx", delegate: relsDelegate)

        var sharedStrings: [String] = []
        if let data = try readOptional("xl/sharedStrings.xml") {
            let xml = try decodeXML(data, label: "xlsx", partName: "xl/sharedStrings.xml")
            let delegate = SharedStringsXMLDelegate()
            try parseXML(xml, label: "xlsx", delegate: delegate)
            sharedStrings = delegate.strings
        }

        var dateStyles: [Bool] = []
        if let data = try readOptional("xl/styles.xml") {
            let xml = try decodeXML(data, label: "xlsx", partName: "xl/styles.xml")
            let delegate = StylesXMLDelegate()
            try parseXML(xml, label: "xlsx", delegate: delegate)
            dateStyles = delegate.xfFormatIds.map {
                isDateFormat($0, delegate.customFormats[$0])
            }
        }

        var sections: [String] = []
        for (index, sheet) in sheets.enumerated() {
            guard let target = relsDelegate.relationships[sheet.id] else {
                let label = sheet.name.isEmpty ? String(index + 1) : sheet.name
                throw WorkspaceError(
                    "That .xlsx workbook is missing the relationship for worksheet \(label).",
                    "invalid_xlsx"
                )
            }
            let relPath = resolveXlsxTarget(target)
            guard directory[relPath] != nil else {
                throw WorkspaceError("That .xlsx workbook is missing worksheet \(relPath).", "invalid_xlsx")
            }
            let xml = try decodeXML(try readPart(relPath), label: "xlsx", partName: relPath)
            let delegate = WorksheetXMLDelegate(
                sharedStrings: sharedStrings,
                dateStyles: dateStyles,
                date1904: workbookDelegate.date1904
            )
            try parseXML(xml, label: "xlsx", delegate: delegate)
            let sheetName = sheet.name.isEmpty ? "Sheet\(index + 1)" : sheet.name
            sections.append((["=== \(sheetName) ==="] + delegate.rows()).joined(separator: "\n"))
        }
        var out = sections.joined(separator: "\n\n")
        while out.hasSuffix(" ") || out.hasSuffix("\n") || out.hasSuffix("\t") { out.removeLast() }
        return out
    }

    private static func columnName(_ index: Int) -> String {
        var value = index
        var name = ""
        while value >= 0 {
            let remainder = value % 26
            if let scalar = UnicodeScalar(65 + remainder) {
                name = String(scalar) + name
            }
            value = value / 26 - 1
        }
        return name
    }

    static func textToXlsx(_ text: String) -> Data {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var lines = normalized.components(separatedBy: "\n")
        if !lines.isEmpty && lines.last == "" && normalized.hasSuffix("\n") { lines.removeLast() }
        var rowsXML = ""
        for (rowIndex, line) in lines.enumerated() {
            var cellsXML = ""
            for (colIndex, cell) in line.components(separatedBy: "\t").enumerated() where !cell.isEmpty {
                let ref = "\(columnName(colIndex))\(rowIndex + 1)"
                cellsXML += "<c r=\"\(ref)\" t=\"inlineStr\"><is><t xml:space=\"preserve\">\(escapeXML(cell))</t></is></c>"
            }
            if cellsXML.isEmpty {
                rowsXML += "<row r=\"\(rowIndex + 1)\"/>"
            } else {
                rowsXML += "<row r=\"\(rowIndex + 1)\">\(cellsXML)</row>"
            }
        }
        let sheetXML = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>\(rowsXML)</sheetData></worksheet>"
        let workbookXML = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>"
        let contentTypes = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/></Types>"
        let rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>"
        let workbookRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>"
        return makeZip([
            (name: "[Content_Types].xml", data: Data(contentTypes.utf8)),
            (name: "_rels/.rels", data: Data(rels.utf8)),
            (name: "xl/workbook.xml", data: Data(workbookXML.utf8)),
            (name: "xl/_rels/workbook.xml.rels", data: Data(workbookRels.utf8)),
            (name: "xl/worksheets/sheet1.xml", data: Data(sheetXML.utf8)),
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
