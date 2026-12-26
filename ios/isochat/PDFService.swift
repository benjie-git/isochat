import Foundation
import PDFKit
import UIKit

struct PdfError: Error {
    let code: String
    let message: String
}

/// iOS port of lib/pdf.js using PDFKit for text extraction and CoreGraphics /
/// UIKit for rendering scanned pages as JPEG images.
enum PDFService {
    static let maxPdfBytes = 25 * 1024 * 1024
    static let maxPdfPages = 200
    static let maxPdfChars = 300_000
    static let maxPdfImagePages = 10
    static let maxPdfImageDimension = 1800
    static let pdfImageQuality: CGFloat = 0.82
    static let truncationNote = "\n\n[… PDF text was truncated to keep the request manageable …]"

    struct TextResult {
        let text: String
        let pages: Int
        let extractedPages: Int
        let truncated: Bool
    }

    static func extractPdf(data: Data, cancel: CancellationToken? = nil) throws -> [String: Any] {
        try validate(data)
        try checkCancel(cancel)
        guard let doc = PDFDocument(data: data) else {
            throw PdfError(code: "pdf_invalid", message: "Could not read that PDF. It may be damaged or use an unsupported format.")
        }
        if doc.isLocked {
            throw PdfError(code: "pdf_password", message: "That PDF is password-protected, so its text can’t be extracted.")
        }
        if doc.pageCount <= 0 {
            throw PdfError(code: "pdf_invalid", message: "Could not read that PDF. It may be damaged or use an unsupported format.")
        }
        let hasEmbeddedImage = containsImageSubtype(data)
        var textResult: TextResult?
        do {
            textResult = try extractText(doc: doc, cancel: cancel)
        } catch let error as PdfError where error.code == "pdf_no_text" {
            textResult = nil
        }
        if let textResult = textResult, !shouldRenderAsImages(textResult, hasEmbeddedImage: hasEmbeddedImage) {
            var out: [String: Any] = [
                "kind": "text",
                "text": textResult.text,
                "pages": textResult.pages,
                "extractedPages": textResult.extractedPages,
                "truncated": textResult.truncated,
            ]
            out["ok"] = true
            return out
        }
        let imageResult = try renderImages(doc: doc, cancel: cancel)
        var out: [String: Any] = [
            "kind": "images",
            "pages": imageResult.pages,
            "renderedPages": imageResult.renderedPages,
            "truncated": imageResult.truncated,
            "images": imageResult.images,
        ]
        out["ok"] = true
        return out
    }

    static func extractTextOnly(data: Data, cancel: CancellationToken? = nil) throws -> TextResult {
        try validate(data)
        try checkCancel(cancel)
        guard let doc = PDFDocument(data: data) else {
            throw PdfError(code: "pdf_invalid", message: "Could not read that PDF. It may be damaged or use an unsupported format.")
        }
        if doc.isLocked {
            throw PdfError(code: "pdf_password", message: "That PDF is password-protected, so its text can’t be extracted.")
        }
        return try extractText(doc: doc, cancel: cancel)
    }

    private static func validate(_ data: Data) throws {
        if data.isEmpty {
            throw PdfError(code: "pdf_empty", message: "That PDF is empty.")
        }
        if data.count > maxPdfBytes {
            throw PdfError(code: "pdf_too_large", message: "PDFs are limited to 25 MB.")
        }
    }

    private static func checkCancel(_ cancel: CancellationToken?) throws {
        if cancel?.isCancelled == true {
            throw PdfError(code: "pdf_aborted", message: "PDF processing was stopped.")
        }
    }

    static func cleanText(_ raw: String) -> String {
        var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        // Trim trailing spaces on each line.
        text = text.components(separatedBy: "\n").map { line -> String in
            var line = line
            while line.hasSuffix(" ") || line.hasSuffix("\t") { line.removeLast() }
            return line
        }.joined(separator: "\n")
        // Collapse 3+ newlines into 2.
        while text.contains("\n\n\n") {
            text = text.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func extractText(doc: PDFDocument, cancel: CancellationToken?) throws -> TextResult {
        let totalPages = doc.pageCount
        let pageLimit = min(totalPages, maxPdfPages)
        var sections: [String] = []
        var chars = 0
        var truncated = totalPages > maxPdfPages
        var extractedPages = 0

        for n in 1...pageLimit {
            try checkCancel(cancel)
            guard let page = doc.page(at: n - 1) else { continue }
            extractedPages = n
            let pageText = cleanText(page.string ?? "")
            try checkCancel(cancel)
            if pageText.isEmpty { continue }
            let piece = totalPages > 1 ? "[Page \(n)]\n\(pageText)" : pageText
            let separator = sections.isEmpty ? 0 : 2 // "\n\n"
            if chars + separator + piece.count > maxPdfChars {
                let remaining = maxPdfChars - chars - separator
                if remaining > 80 {
                    var cut = String(piece.prefix(remaining))
                    let breaks = [cut.lastIndex(of: "\n"), cut.lastIndex(of: " ")].compactMap { $0 }
                    if let lastBreak = breaks.max(by: { $0 < $1 }) {
                        let prefixLength = cut.distance(from: cut.startIndex, to: lastBreak)
                        if prefixLength > Int(Double(remaining) * 0.6) {
                            cut = String(cut[..<lastBreak])
                        }
                    }
                    sections.append(trimEnd(cut))
                }
                truncated = true
                break
            }
            sections.append(piece)
            chars += separator + piece.count
        }
        if sections.isEmpty {
            throw PdfError(code: "pdf_no_text", message: "No selectable text was found in this PDF.")
        }
        var text = sections.joined(separator: "\n\n")
        if truncated { text += truncationNote }
        return TextResult(text: text, pages: totalPages, extractedPages: extractedPages, truncated: truncated)
    }

    private static func trimEnd(_ text: String) -> String {
        var text = text
        while let last = text.last, last == " " || last == "\n" || last == "\t" { text.removeLast() }
        return text
    }

    private static func containsImageSubtype(_ data: Data) -> Bool {
        let subtype = Data("/Subtype".utf8)
        var searchRange = data.startIndex..<data.endIndex
        while let range = data.range(of: subtype, options: [], in: searchRange) {
            var index = range.upperBound
            while index < data.endIndex {
                let byte = data[index]
                if byte == 0x20 || byte == 0x0a || byte == 0x0d || byte == 0x09 {
                    index += 1
                } else {
                    break
                }
            }
            let image = Data("/Image".utf8)
            if index + image.count <= data.endIndex, data[index..<(index + image.count)] == image {
                return true
            }
            if index >= data.endIndex { break }
            searchRange = index..<data.endIndex
        }
        return false
    }

    private static func shouldRenderAsImages(_ result: TextResult, hasEmbeddedImage: Bool) -> Bool {
        if !hasEmbeddedImage { return false }
        var compact = result.text
        compact = compact.replacingOccurrences(of: truncationNote, with: "")
        if let regex = try? NSRegularExpression(pattern: "\\[Page \\d+\\]\\s*") {
            compact = regex.stringByReplacingMatches(
                in: compact,
                range: NSRange(location: 0, length: (compact as NSString).length),
                withTemplate: ""
            )
        }
        compact = compact.components(separatedBy: .whitespacesAndNewlines).joined()
        let threshold = max(8, result.pages * 12)
        return compact.count < threshold
    }

    private static func renderImages(doc: PDFDocument, cancel: CancellationToken?) throws -> (
        pages: Int,
        renderedPages: Int,
        truncated: Bool,
        images: [[String: Any]]
    ) {
        let totalPages = doc.pageCount
        let pageLimit = min(totalPages, maxPdfImagePages)
        var images: [[String: Any]] = []
        for n in 1...pageLimit {
            try checkCancel(cancel)
            guard let page = doc.page(at: n - 1) else { continue }
            let bounds = page.bounds(for: .mediaBox)
            if bounds.width <= 0 || bounds.height <= 0 {
                throw PdfError(code: "pdf_render_failed", message: "Could not render page \(n) of that scanned PDF.")
            }
            var scale = CGFloat(maxPdfImageDimension) / max(bounds.width, bounds.height)
            scale = min(max(scale, 0.1), 4)
            let width = max(1, Int(ceil(bounds.width * scale)))
            let height = max(1, Int(ceil(bounds.height * scale)))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
            let image = renderer.image { context in
                UIColor.white.setFill()
                context.fill(CGRect(x: 0, y: 0, width: width, height: height))
                let cg = context.cgContext
                cg.saveGState()
                cg.translateBy(x: 0, y: CGFloat(height))
                cg.scaleBy(x: scale, y: -scale)
                page.draw(with: .mediaBox, to: cg)
                cg.restoreGState()
            }
            guard let jpeg = image.jpegData(compressionQuality: pdfImageQuality) else {
                throw PdfError(code: "pdf_render_failed", message: "Could not render page \(n) of that scanned PDF.")
            }
            images.append([
                "page": n,
                "mime": "image/jpeg",
                "width": width,
                "height": height,
                "dataUrl": "data:image/jpeg;base64,\(jpeg.base64EncodedString())",
            ])
            try checkCancel(cancel)
        }
        if images.isEmpty {
            throw PdfError(code: "pdf_no_text", message: "No selectable text was found in this PDF.")
        }
        return (totalPages, images.count, totalPages > images.count, images)
    }
}
