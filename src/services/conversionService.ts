import fs from "fs";
import fsPromises from "fs/promises";
import path from "path";
import mammoth from "mammoth";
import { extractText, extractLinks, getMeta } from "unpdf";
import { parse as csvParse } from "csv-parse/sync";
import { stringify as csvStringify } from "csv-stringify/sync";
import * as XLSX from "xlsx";
import { JSDOM } from "jsdom";
import unzipper from "unzipper";
import { execFile } from "child_process";
import { promisify } from "util";
import { pathToFileURL } from "node:url";
import { pdfToDocx, pdfToImageDocx } from "./pdfToWord";
import { UnsupportedConversionError, InvalidDocumentError, parseDocument } from "./conversionErrors";

export { UnsupportedConversionError, InvalidDocumentError } from "./conversionErrors";
import {
  Document as DocxDocument,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
} from "docx";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

// Utility helpers
const ensureDir = async (dirPath: string) => {
  try {
    await fs.promises.mkdir(dirPath, { recursive: true });
  } catch (err: any) {
    // If directory already exists or creation failed, rethrow
    if (err.code !== "EEXIST") throw err;
  }
};

const execFileAsync = promisify(execFile);
const windowsOfficePath = process.platform === "win32" && process.env.ProgramFiles
  ? path.join(process.env.ProgramFiles, "LibreOffice", "program", "soffice.com")
  : "";
const sofficePath = process.env.LIBREOFFICE_PATH ||
  (windowsOfficePath && fs.existsSync(windowsOfficePath) ? windowsOfficePath : "soffice");
const officeFilters = { pdf: "pdf:writer_pdf_Export", docx: "docx:Office Open XML Text", doc: "doc:MS Word 97" };

// Use Writer export filters for Word documents and PDFs.
const convertWithLibreOffice = async (
  buffer: Buffer,
  from: "docx" | "doc",
  to: "pdf" | "docx" | "doc",
  outputDir: string,
): Promise<Buffer> => {
  const workDir = await fsPromises.mkdtemp(path.join(outputDir, "office-"));
  try {
    const inputPath = path.join(workDir, "input." + from);
    await fsPromises.writeFile(inputPath, buffer);
    await execFileAsync(sofficePath, [
      "-env:UserInstallation=" + pathToFileURL(path.join(workDir, "profile")).href,
      "--headless",
      "--convert-to", officeFilters[to],
      "--outdir", workDir,
      inputPath,
    ], { timeout: 60000, windowsHide: true });
    return await fsPromises.readFile(path.join(workDir, "input." + to));
  } finally {
    await fsPromises.rm(workDir, { recursive: true, force: true, maxRetries: 3 });
  }
};

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Text-only helpers (no layout preservation)
const docxFromText = async (text: string) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  const paragraphs: Paragraph[] = [];

  const makeTextRuns = (line: string) => {
    const runs: TextRun[] = [];

    // Bold: **bold**
    line = line.replace(/\*\*(.*?)\*\*/g, (_, t) => `{{BOLD:${t}}}`);

    // Italic: *italic*
    line = line.replace(/\*(.*?)\*/g, (_, t) => `{{ITALIC:${t}}}`);

    // Underline: __underline__
    line = line.replace(/__(.*?)__/g, (_, t) => `{{UNDERLINE:${t}}}`);

    // Split into tokens
    const tokens = line.split(/({{.*?}})/);

    for (const token of tokens) {
      if (!token) continue;

      if (token.startsWith("{{BOLD:")) {
        runs.push(new TextRun({ text: token.slice(7, -2), bold: true }));
      } else if (token.startsWith("{{ITALIC:")) {
        runs.push(new TextRun({ text: token.slice(9, -2), italics: true }));
      } else if (token.startsWith("{{UNDERLINE:")) {
        runs.push(
          new TextRun({
            text: token.slice(12, -2),
            underline: {},
          })
        );
      } else {
        runs.push(new TextRun(token));
      }
    }

    return runs;
  };

  for (let line of lines) {
    const trimmed = line.trim();

    // 🔹 Empty line = paragraph break
    if (trimmed === "") {
      paragraphs.push(new Paragraph(""));
      continue;
    }

    // 🔹 Headings: ## H2, ### H3
    if (trimmed.startsWith("### ")) {
      paragraphs.push(
        new Paragraph({
          text: trimmed.substring(4),
          heading: HeadingLevel.HEADING_3,
        })
      );
      continue;
    }

    if (trimmed.startsWith("## ")) {
      paragraphs.push(
        new Paragraph({
          text: trimmed.substring(3),
          heading: HeadingLevel.HEADING_2,
        })
      );
      continue;
    }

    if (trimmed.startsWith("# ")) {
      paragraphs.push(
        new Paragraph({
          text: trimmed.substring(2),
          heading: HeadingLevel.HEADING_1,
        })
      );
      continue;
    }

    // 🔹 Bullet list: "- item"
    if (trimmed.startsWith("- ")) {
      paragraphs.push(
        new Paragraph({
          children: makeTextRuns(trimmed.substring(2)),
          bullet: { level: 0 },
        })
      );
      continue;
    }

    // 🔹 Numbered list: "1. item"
    if (/^\d+\.\s+/.test(trimmed)) {
      paragraphs.push(
        new Paragraph({
          children: makeTextRuns(trimmed.replace(/^\d+\.\s+/, "")),
          numbering: {
            reference: "numbered-list",
            level: 0,
          },
        })
      );
      continue;
    }

    // 🔹 Normal text paragraph
    paragraphs.push(
      new Paragraph({
        children: makeTextRuns(line),
      })
    );
  }

  // Wrap everything in a DOCX document
  const doc = new DocxDocument({
    sections: [
      {
        properties: {},
        children: paragraphs,
      },
    ],
  });

  return Packer.toBuffer(doc);
};

export const createDocxFromText = async (text: string, outputPath: string) => {
  await fsPromises.writeFile(outputPath, await docxFromText(text));
};

export const createPdfFromText = async (text: string, outputPath: string) => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const fontSize = 12;
  const lineHeight = fontSize * 1.2;
  const paragraphSpacing = lineHeight; // extra space between paragraphs
  const margin = 50;

  let page = pdfDoc.addPage();
  let { width, height } = page.getSize();
  let y = height - margin;
  const usableWidth = () => width - margin * 2;

  const newPage = () => {
    page = pdfDoc.addPage();
    const size = page.getSize();
    width = size.width;
    height = size.height;
    y = height - margin;
  };

  // Breaks a very long "word" into chunks that fit the available width
  const breakLongWord = (word: string, maxWidth: number) => {
    const chunks: string[] = [];
    let start = 0;
    while (start < word.length) {
      let end = start + 1;
      while (
        end <= word.length &&
        font.widthOfTextAtSize(word.slice(start, end), fontSize) <= maxWidth
      ) {
        end++;
      }
      // end is one past the last fitting char
      if (end === start + 1) {
        // single character doesn't fit (extremely narrow width) — force 1 char
        chunks.push(word.slice(start, start + 1));
        start = start + 1;
      } else {
        chunks.push(word.slice(start, end - 1));
        start = end - 1;
      }
    }
    return chunks;
  };

  // Split text into lines by preserving explicit newlines.
  // This keeps empty lines as paragraph breaks.
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];

    // If the line is empty -> paragraph / blank line
    if (rawLine.trim() === "") {
      y -= paragraphSpacing;
      if (y < margin) newPage();
      continue;
    }

    // Wrap the line by words
    const words = rawLine.split(/\s+/);
    let currentLine = "";

    for (let w = 0; w < words.length; w++) {
      const word = words[w];
      const testLine = currentLine ? `${currentLine} ${word}` : word;
      const testWidth = font.widthOfTextAtSize(testLine, fontSize);

      if (testWidth <= usableWidth()) {
        currentLine = testLine;
      } else {
        // If currentLine is empty, that means single word is longer than line width.
        if (!currentLine) {
          // Break the long word into chunks that fit
          const chunks = breakLongWord(word, usableWidth());
          for (let c = 0; c < chunks.length; c++) {
            // place each chunk on its own line
            if (y < margin) newPage();
            page.drawText(chunks[c], {
              x: margin,
              y,
              size: fontSize,
              font,
            });
            y -= lineHeight;
          }
        } else {
          // draw the currentLine, start a new line with the word
          if (y < margin) newPage();
          page.drawText(currentLine, {
            x: margin,
            y,
            size: fontSize,
            font,
          });
          y -= lineHeight;

          // Now try to put the word on the new line
          const wordWidth = font.widthOfTextAtSize(word, fontSize);
          if (wordWidth <= usableWidth()) {
            currentLine = word;
          } else {
            // word still too long — break it
            const chunks = breakLongWord(word, usableWidth());
            currentLine = chunks.pop() || "";
            for (let c = 0; c < chunks.length; c++) {
              if (y < margin) newPage();
              page.drawText(chunks[c], {
                x: margin,
                y,
                size: fontSize,
                font,
              });
              y -= lineHeight;
            }
          }
        }
      }
    }

    // draw whatever remains in currentLine
    if (currentLine) {
      if (y < margin) newPage();
      page.drawText(currentLine, {
        x: margin,
        y,
        size: fontSize,
        font,
      });
      y -= lineHeight;
    }

    // After each original newline, we treat it as a line break.
    // Add small gap between lines handled by lineHeight; additional gap between paragraphs handled above for empty lines.
  }

  const pdfBytes = await pdfDoc.save();
  await fsPromises.writeFile(outputPath, pdfBytes);
};

async function readPdfText(buffer: Buffer, requireText = true) {
  const { text } = await parseDocument("PDF", () => extractText(new Uint8Array(buffer)));
  if (requireText && !text.some((page) => page.trim())) {
    throw new InvalidDocumentError("This PDF has no selectable text. Use a searchable PDF or run OCR first.");
  }
  return text;
}

const getExt = (fileName: string) =>
  path.extname(fileName).replace(".", "").toLowerCase();

export type ConvertOptions = {
  inputPath: string; // existing file path
  outputDir?: string; // optional output directory
  fromFormat?: string; // optional override
  toFormat: string;
  originalFileName?: string;
  outputFileName?: string;
  onFormattingFallback?: () => void;
  onOcrUsed?: () => void;
  pdfWordOutput?: "images" | "editable";
  mode?: "text" | "original"; // text-only vs layout-preserving (when available)
};

export const convertFile = async (opts: ConvertOptions): Promise<string> => {
  const {
    inputPath,
    outputDir = path.join(process.cwd(), "converted_files"),
    fromFormat: fromOverride,
    toFormat,
    mode: modeOverride,
  } = opts;

  if (!inputPath || !toFormat)
    throw new Error("inputPath and toFormat are required");

  if (!fs.existsSync(inputPath))
    throw new Error(`Input file not found: ${inputPath}`);

  await ensureDir(outputDir);

  // Prefer real original filename (e.g. "invoice.pdf")
  const originalName = opts.originalFileName
    ? path.basename(opts.originalFileName, path.extname(opts.originalFileName))
    : path.basename(inputPath, path.extname(inputPath));

  const fromFormat = fromOverride
    ? fromOverride.toLowerCase()
    : getExt(inputPath);

  const toFmt = toFormat.toLowerCase();
  const mode: "text" | "original" =
    modeOverride ?? ((fromFormat === "docx" || fromFormat === "doc") && toFmt === "pdf" ? "original" : "text");

  // Create clean output filename
  const outputFileName = opts.outputFileName ?? `${originalName}_converted.${toFmt}`;
  const outputPath = path.join(outputDir, outputFileName);

  const buffer = await fsPromises.readFile(inputPath);
  const title = escapeHtml(originalName);
  const readWordDocument = () => fromFormat === "doc"
    ? convertWithLibreOffice(buffer, "doc", "docx", outputDir)
    : Promise.resolve(buffer);

  const wordText = async () => {
    const word = await readWordDocument();
    return parseDocument("Word", () => mammoth.extractRawText({ buffer: word }));
  };

  try {
    // TXT -> MD or TXT -> TXT (passthrough)
    if (fromFormat === "txt" && (toFmt === "md" || toFmt === "txt")) {
      await fsPromises.writeFile(outputPath, buffer.toString("utf-8"));
      return outputPath;
    }

    // MD -> TXT (treat markdown as plain text)
    if (fromFormat === "md" && toFmt === "txt") {
      await fsPromises.writeFile(outputPath, buffer.toString("utf-8"));
      return outputPath;
    }

    // MD -> HTML (very simple wrapper, no markdown rendering engine)
    if (fromFormat === "md" && toFmt === "html") {
      const md = buffer.toString("utf-8");
      const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title></head><body><pre>${md
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</pre></body></html>`;
      await fsPromises.writeFile(outputPath, html, "utf-8");
      return outputPath;
    }

    // HTML -> TXT (strip tags)
    if (fromFormat === "html" && toFmt === "txt") {
      const dom = new JSDOM(buffer.toString("utf-8"));
      const text = dom.window.document.body.textContent || "";
      await fsPromises.writeFile(outputPath, text);
      return outputPath;
    }

    // HTML -> MD (very naive: use text content as markdown)
    if (fromFormat === "html" && toFmt === "md") {
      const dom = new JSDOM(buffer.toString("utf-8"));
      const text = dom.window.document.body.textContent || "";
      await fsPromises.writeFile(outputPath, text, "utf-8");
      return outputPath;
    }

    // DOCX/DOC -> PDF (original formatting via LibreOffice, fallback to text-only)
    if ((fromFormat === "docx" || fromFormat === "doc") && toFmt === "pdf") {
      const textOnly = async () => {
        const result = await wordText();
        await createPdfFromText(result.value, outputPath);
      };

      if (mode === "original") {
        try {
          const result = await convertWithLibreOffice(buffer, fromFormat, "pdf", outputDir);
          await fsPromises.writeFile(outputPath, result);
          return outputPath;
        } catch (e) {
          console.error(
            "LibreOffice DOCX/DOC -> PDF failed, falling back to text-only:",
            e
          );
          await textOnly();
          opts.onFormattingFallback?.();
          return outputPath;
        }
      } else {
        await textOnly();
        return outputPath;
      }
    }

    // DOCX/DOC -> TXT (using mammoth)
    if ((fromFormat === "docx" || fromFormat === "doc") && toFmt === "txt") {
      const result = await wordText();
      await fsPromises.writeFile(outputPath, result.value);
      return outputPath;
    }

    // DOCX/DOC -> HTML (using mammoth)
    if ((fromFormat === "docx" || fromFormat === "doc") && toFmt === "html") {
      const word = await readWordDocument();
      const { value: html } = await parseDocument("Word", () => mammoth.convertToHtml({ buffer: word }));
      const wrappedHtml = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title></head><body>${html}</body></html>`;
      await fsPromises.writeFile(outputPath, wrappedHtml, "utf-8");
      return outputPath;
    }

    // DOCX/DOC -> MD (treat extracted text as markdown)
    if ((fromFormat === "docx" || fromFormat === "doc") && toFmt === "md") {
      const result = await wordText();
      await fsPromises.writeFile(outputPath, result.value, "utf-8");
      return outputPath;
    }

    if (fromFormat === "pdf" && (toFmt === "docx" || toFmt === "doc")) {
      const docx = opts.pdfWordOutput === "images" ? await pdfToImageDocx(buffer) : await pdfToDocx(buffer, opts.onOcrUsed);
      const output = toFmt === "docx" ? docx : await convertWithLibreOffice(docx, "docx", "doc", outputDir);
      await fsPromises.writeFile(outputPath, output);
      return outputPath;
    }

    // PDF -> TXT (using unpdf extractText)
    if (fromFormat === "pdf" && toFmt === "txt") {
      const pages = await readPdfText(buffer);
      const outputText = Array.isArray(pages)
        ? pages.join("\n\n")
        : String(pages || "");
      await fsPromises.writeFile(outputPath, outputText, "utf-8");
      return outputPath;
    }

    // PDF -> HTML (simple text-based HTML, no layout engine)
    if (fromFormat === "pdf" && toFmt === "html") {
      const pages = await readPdfText(buffer);
      const safe = (t: string) =>
        t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

      const body = (Array.isArray(pages) ? pages : [String(pages || "")])
        .map(
          (p, i) =>
            `<section><h2>Page ${i + 1}</h2><pre>${safe(p)}</pre></section>`
        )
        .join("\n\n");

      const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
      await fsPromises.writeFile(outputPath, html, "utf-8");
      return outputPath;
    }

    // PDF -> MD (text-only markdown)
    if (fromFormat === "pdf" && toFmt === "md") {
      const pages = await readPdfText(buffer);
      const md = (Array.isArray(pages) ? pages : [String(pages || "")])
        .map((p, i) => `## Page ${i + 1}\n\n${p}`)
        .join("\n\n");
      await fsPromises.writeFile(outputPath, md, "utf-8");
      return outputPath;
    }

    // PDF -> JSON (text + meta + links)
    if (fromFormat === "pdf" && toFmt === "json") {
      const uint = new Uint8Array(buffer);
      const pages = await readPdfText(buffer, false);
      const meta = await getMeta(uint).catch(() => ({} as any));
      // extractLinks expects buffer/uint8
      const links = await (async () => {
        try {
          const l = await (await import("unpdf")).extractLinks(uint);
          return l;
        } catch {
          return [];
        }
      })();

      const jsonOut = { meta, pages, links };
      await fsPromises.writeFile(
        outputPath,
        JSON.stringify(jsonOut, null, 2),
        "utf-8"
      );
      return outputPath;
    }

    // CSV -> JSON
    if (fromFormat === "csv" && toFmt === "json") {
      const text = buffer.toString("utf-8");
      const records = await parseDocument("CSV", () => csvParse(text, { columns: true, skip_empty_lines: true }));
      await fsPromises.writeFile(
        outputPath,
        JSON.stringify(records, null, 2),
        "utf-8"
      );
      return outputPath;
    }

    // CSV -> HTML table
    if (fromFormat === "csv" && toFmt === "html") {
      const text = buffer.toString("utf-8");
      const records = await parseDocument("CSV", () => csvParse(text, { columns: true, skip_empty_lines: true }));
      const headers = Object.keys(records[0] || {});
      const headerRow = headers
        .map(
          (h) =>
            `<th>${h
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;")}</th>`
        )
        .join("");
      const bodyRows = records
        .map(
          (row: any) =>
            `<tr>${headers
              .map(
                (h) =>
                  `<td>${String(row[h] ?? "")
                    .replace(/&/g, "&amp;")
                    .replace(/</g, "&lt;")
                    .replace(/>/g, "&gt;")}</td>`
              )
              .join("")}</tr>`
        )
        .join("");

      const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title></head><body><table border="1"><thead><tr>${headerRow}</tr></thead><tbody>${bodyRows}</tbody></table></body></html>`;
      await fsPromises.writeFile(outputPath, html, "utf-8");
      return outputPath;
    }

    // JSON -> CSV
    if (fromFormat === "json" && toFmt === "csv") {
      const data = await parseDocument("JSON", () => JSON.parse(buffer.toString("utf-8")));
      const csv = await parseDocument("tabular JSON", () => csvStringify(data, { header: true }));
      await fsPromises.writeFile(outputPath, csv, "utf-8");
      return outputPath;
    }

    // JSON -> HTML (pretty-printed JSON in <pre>)
    if (fromFormat === "json" && toFmt === "html") {
      const data = await parseDocument("JSON", () => JSON.parse(buffer.toString("utf-8")));
      const jsonPretty = JSON.stringify(data, null, 2)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title></head><body><pre>${jsonPretty}</pre></body></html>`;
      await fsPromises.writeFile(outputPath, html, "utf-8");
      return outputPath;
    }

    // XLSX/XLS -> CSV (first sheet)
    if (
      (fromFormat === "xlsx" || fromFormat === "xls") &&
      (toFmt === "csv" || toFmt === "txt")
    ) {
      const workbook = await parseDocument("Excel", () => XLSX.read(buffer, { type: "buffer" }));
      const firstSheetName = workbook.SheetNames[0];
      const csv = XLSX.utils.sheet_to_csv(workbook.Sheets[firstSheetName]);
      await fsPromises.writeFile(outputPath, csv, "utf-8");
      return outputPath;
    }

    // XLSX/XLS -> JSON (first sheet)
    if ((fromFormat === "xlsx" || fromFormat === "xls") && toFmt === "json") {
      const workbook = await parseDocument("Excel", () => XLSX.read(buffer, { type: "buffer" }));
      const firstSheetName = workbook.SheetNames[0];
      const json = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheetName]);
      await fsPromises.writeFile(
        outputPath,
        JSON.stringify(json, null, 2),
        "utf-8"
      );
      return outputPath;
    }

    // CSV -> XLSX/XLS
    if (fromFormat === "csv" && (toFmt === "xlsx" || toFmt === "xls")) {
      const text = buffer.toString("utf-8");
      const records = await parseDocument("CSV", () => csvParse(text, { columns: true, skip_empty_lines: true }));
      const ws = XLSX.utils.json_to_sheet(records);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
      const outBuf = XLSX.write(wb, { type: "buffer", bookType: toFmt as any });
      await fsPromises.writeFile(outputPath, outBuf);
      return outputPath;
    }

    throw new UnsupportedConversionError(
      "Conversion from " + fromFormat + " to " + toFmt + " is not supported.",
    );
  } catch (err) {
    console.error("Conversion error:", err);
    throw err;
  }
};

export default convertFile;
