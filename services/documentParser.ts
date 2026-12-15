/**
 * Client-Side Universal Document Parser & Public Google Docs Importer
 *
 * Parses .md, .txt, .docx, .odt, .pptx, .pdf, .json, .csv, and image files
 * directly in the browser using JSZip + native XML DOMParser (zero cloud lock-in).
 * Also imports publicly shared Google Docs via the domain-locked server route.
 */

import JSZip from 'jszip';
import type { Attachment, SourceFormat } from '../types';

export type ParsedAttachment = Attachment & {
  name: string;
  sourceFormat: SourceFormat;
  sourceOrigin: 'local' | 'google_docs_url';
  summaryMeta: string;
};

export const ACCEPTED_UPLOAD_EXTENSIONS =
  '.pdf,.md,.markdown,.txt,.docx,.odt,.pptx,.json,.csv,.png,.jpg,.jpeg,.webp';

const MAX_LOCAL_FILE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : '';
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseXmlSafely(xmlText: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError) {
    throw new Error('The document XML structure could not be parsed.');
  }
  return doc;
}

function getLocalName(node: Element): string {
  return node.localName || node.nodeName.split(':').pop() || node.nodeName;
}

/**
 * Extracts structured text (headings, paragraphs, tables) from Word .docx (OOXML)
 */
async function parseDocxArchive(arrayBuffer: ArrayBuffer): Promise<{ text: string; wordCount: number }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(arrayBuffer);
  } catch {
    throw new Error('Could not open DOCX file. Make sure it is a valid, non-password-protected .docx archive.');
  }

  const docEntry = zip.file('word/document.xml');
  if (!docEntry) {
    throw new Error('Invalid DOCX structure: missing word/document.xml.');
  }

  const xmlText = await docEntry.async('string');
  const doc = parseXmlSafely(xmlText);
  const body = doc.getElementsByTagNameNS('*', 'body')[0] || doc.documentElement;
  const blocks: string[] = [];

  const extractParagraphText = (pEl: Element): string => {
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        const name = getLocalName(el);
        if (name === 't' || name === 'delText') {
          if (el.textContent) parts.push(el.textContent);
          return;
        }
        if (name === 'tab') {
          parts.push('\t');
          return;
        }
        if (name === 'br' || name === 'cr') {
          parts.push('\n');
          return;
        }
      }
      for (let i = 0; i < node.childNodes.length; i++) {
        walk(node.childNodes[i]);
      }
    };
    walk(pEl);
    return parts.join('').trim();
  };

  const getHeadingLevel = (pEl: Element): number => {
    const pStyle = pEl.getElementsByTagNameNS('*', 'pStyle')[0];
    const val = pStyle?.getAttribute('w:val') || pStyle?.getAttribute('val') || '';
    const match = val.match(/^Heading(\d)$/i);
    if (match) return Math.min(6, Math.max(1, parseInt(match[1], 10)));
    if (/^Title$/i.test(val)) return 1;
    if (/^Subtitle$/i.test(val)) return 2;
    return 0;
  };

  for (let i = 0; i < body.childNodes.length; i++) {
    const child = body.childNodes[i];
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as Element;
    const name = getLocalName(el);

    if (name === 'p') {
      const line = extractParagraphText(el);
      if (!line) continue;
      const headingLevel = getHeadingLevel(el);
      blocks.push(headingLevel > 0 ? `${'#'.repeat(headingLevel)} ${line}` : line);
    } else if (name === 'tbl') {
      const rows = Array.from(el.getElementsByTagNameNS('*', 'tr'));
      const rowLines: string[] = [];
      for (const row of rows) {
        const cells = Array.from(row.getElementsByTagNameNS('*', 'tc')).map((cell) => {
          const cellParas = Array.from(cell.getElementsByTagNameNS('*', 'p'))
            .map(extractParagraphText)
            .filter(Boolean)
            .join(' ');
          return cellParas.replace(/\|/g, '\\|');
        });
        if (cells.some(Boolean)) {
          rowLines.push(`| ${cells.join(' | ')} |`);
        }
      }
      if (rowLines.length > 0) {
        blocks.push(rowLines.join('\n'));
      }
    }
  }

  const text = normalizeWhitespace(blocks.join('\n\n'));
  if (!text) {
    throw new Error('No readable text was found inside this DOCX document.');
  }

  return { text, wordCount: countWords(text) };
}

/**
 * Extracts structured text (headings, paragraphs, lists, tables) from LibreOffice .odt (OpenDocument)
 */
async function parseOdtArchive(arrayBuffer: ArrayBuffer): Promise<{ text: string; wordCount: number }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(arrayBuffer);
  } catch {
    throw new Error('Could not open ODT file. Make sure it is a valid, non-password-protected .odt document.');
  }

  const contentEntry = zip.file('content.xml');
  if (!contentEntry) {
    throw new Error('Invalid ODT structure: missing content.xml.');
  }

  const xmlText = await contentEntry.async('string');
  const doc = parseXmlSafely(xmlText);
  const officeText = doc.getElementsByTagNameNS('*', 'text')[0] || doc.documentElement;
  const blocks: string[] = [];

  const extractInlineText = (node: Node): string => {
    const parts: string[] = [];
    const walk = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) {
        if (n.nodeValue) parts.push(n.nodeValue);
        return;
      }
      if (n.nodeType === Node.ELEMENT_NODE) {
        const el = n as Element;
        const name = getLocalName(el);
        if (name === 's') {
          const count = parseInt(el.getAttribute('text:c') || el.getAttribute('c') || '1', 10);
          parts.push(' '.repeat(Math.min(Math.max(count || 1, 1), 16)));
          return;
        }
        if (name === 'tab') {
          parts.push('\t');
          return;
        }
        if (name === 'line-break') {
          parts.push('\n');
          return;
        }
      }
      for (let i = 0; i < n.childNodes.length; i++) {
        walk(n.childNodes[i]);
      }
    };
    walk(node);
    return parts.join('').trim();
  };

  const visitBlock = (el: Element) => {
    const name = getLocalName(el);
    if (name === 'h') {
      const line = extractInlineText(el);
      if (!line) return;
      const level = parseInt(el.getAttribute('text:outline-level') || el.getAttribute('outline-level') || '1', 10);
      const clamped = Math.min(6, Math.max(1, Number.isNaN(level) ? 1 : level));
      blocks.push(`${'#'.repeat(clamped)} ${line}`);
      return;
    }
    if (name === 'p') {
      const line = extractInlineText(el);
      if (line) blocks.push(line);
      return;
    }
    if (name === 'list') {
      const items = Array.from(el.getElementsByTagNameNS('*', 'list-item'));
      const listLines = items
        .map((item) => {
          const itemParas = Array.from(item.getElementsByTagNameNS('*', 'p'))
            .map(extractInlineText)
            .filter(Boolean)
            .join(' ');
          return itemParas ? `- ${itemParas}` : '';
        })
        .filter(Boolean);
      if (listLines.length > 0) blocks.push(listLines.join('\n'));
      return;
    }
    if (name === 'table') {
      const rows = Array.from(el.getElementsByTagNameNS('*', 'table-row'));
      const rowLines: string[] = [];
      for (const row of rows) {
        const cells = Array.from(row.getElementsByTagNameNS('*', 'table-cell')).map((cell) =>
          Array.from(cell.getElementsByTagNameNS('*', 'p'))
            .map(extractInlineText)
            .filter(Boolean)
            .join(' ')
            .replace(/\|/g, '\\|')
        );
        if (cells.some(Boolean)) {
          rowLines.push(`| ${cells.join(' | ')} |`);
        }
      }
      if (rowLines.length > 0) blocks.push(rowLines.join('\n'));
      return;
    }
    if (name === 'section') {
      for (let i = 0; i < el.childNodes.length; i++) {
        const c = el.childNodes[i];
        if (c.nodeType === Node.ELEMENT_NODE) visitBlock(c as Element);
      }
    }
  };

  for (let i = 0; i < officeText.childNodes.length; i++) {
    const child = officeText.childNodes[i];
    if (child.nodeType === Node.ELEMENT_NODE) {
      visitBlock(child as Element);
    }
  }

  const text = normalizeWhitespace(blocks.join('\n\n'));
  if (!text) {
    throw new Error('No readable text was found inside this ODT document.');
  }

  return { text, wordCount: countWords(text) };
}

/**
 * Extracts slide-ordered text and speaker notes from PowerPoint .pptx (OOXML)
 */
async function parsePptxArchive(
  arrayBuffer: ArrayBuffer
): Promise<{ text: string; slideCount: number; wordCount: number }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(arrayBuffer);
  } catch {
    throw new Error('Could not open PPTX file. Make sure it is a valid, non-password-protected .pptx presentation.');
  }

  const slidePaths = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      return na - nb;
    });

  if (slidePaths.length === 0) {
    throw new Error('No slides were found inside this PPTX archive.');
  }

  const extractDrawingText = (xmlText: string): string => {
    const doc = parseXmlSafely(xmlText);
    const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'));
    const lines: string[] = [];

    for (const p of paragraphs) {
      const tNodes = Array.from(p.getElementsByTagNameNS('*', 't'));
      const line = tNodes
        .map((t) => t.textContent || '')
        .join('')
        .trim();
      if (line) lines.push(line);
    }
    return lines.join('\n');
  };

  const slideSections: string[] = [];

  for (const slidePath of slidePaths) {
    const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || String(slideSections.length + 1);
    const slideXml = await zip.file(slidePath)!.async('string');
    const slideText = extractDrawingText(slideXml);

    // Match corresponding speaker notes if present
    let notesText = '';
    const notesPath = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    const notesFile = zip.file(notesPath);
    if (notesFile) {
      try {
        const notesXml = await notesFile.async('string');
        const extractedNotes = extractDrawingText(notesXml);
        // Strip solitary slide number tokens that PowerPoint embeds in notes placeholders
        const cleanedNotes = extractedNotes
          .split('\n')
          .filter((l) => l.trim() && l.trim() !== slideNum)
          .join('\n')
          .trim();
        if (cleanedNotes) {
          notesText = cleanedNotes;
        }
      } catch {
        // Non-fatal if a notes XML is malformed
      }
    }

    if (slideText || notesText) {
      let section = `## Slide ${slideNum}`;
      if (slideText) section += `\n${slideText}`;
      if (notesText) section += `\n\nSpeaker Notes:\n${notesText}`;
      slideSections.push(section);
    }
  }

  const text = normalizeWhitespace(slideSections.join('\n\n'));
  if (!text) {
    throw new Error('No readable text was found in this PPTX presentation (slides may contain only images).');
  }

  return {
    text,
    slideCount: slidePaths.length,
    wordCount: countWords(text),
  };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      if (!base64) {
        reject(new Error('Failed to read file bytes.'));
        return;
      }
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to read the selected file.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Parses any supported local file (.pdf, .md, .txt, .docx, .odt, .pptx, .json, .csv, images)
 * into a normalized Attachment ready for Gemini generation.
 */
export async function parseUploadedFile(file: File): Promise<ParsedAttachment> {
  if (file.size === 0) {
    throw new Error('The selected file is empty.');
  }
  if (file.size > MAX_LOCAL_FILE_BYTES) {
    throw new Error(`File is too large (${formatFileSize(file.size)}). Maximum supported size is 25 MB.`);
  }

  const ext = getFileExtension(file.name);
  const mime = (file.type || '').toLowerCase();

  // Images
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
    const data = await readFileAsBase64(file);
    return {
      type: 'image',
      mimeType: mime || `image/${ext === 'jpg' ? 'jpeg' : ext || 'png'}`,
      data,
      name: file.name,
      sourceFormat: 'image',
      sourceOrigin: 'local',
      summaryMeta: `Image · ${formatFileSize(file.size)}`,
    };
  }

  // PDF (native Gemini multimodal ingestion)
  if (mime === 'application/pdf' || ext === 'pdf') {
    const data = await readFileAsBase64(file);
    return {
      type: 'pdf',
      mimeType: 'application/pdf',
      data,
      name: file.name,
      sourceFormat: 'pdf',
      sourceOrigin: 'local',
      summaryMeta: `PDF · ${formatFileSize(file.size)}`,
    };
  }

  // Word .docx
  if (
    ext === 'docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const buffer = await file.arrayBuffer();
    const { text, wordCount } = await parseDocxArchive(buffer);
    return {
      type: 'text',
      mimeType: 'text/plain',
      data: text,
      name: file.name,
      sourceFormat: 'docx',
      sourceOrigin: 'local',
      summaryMeta: `DOCX · ${wordCount.toLocaleString()} words`,
    };
  }

  // LibreOffice / OpenDocument .odt
  if (ext === 'odt' || mime === 'application/vnd.oasis.opendocument.text') {
    const buffer = await file.arrayBuffer();
    const { text, wordCount } = await parseOdtArchive(buffer);
    return {
      type: 'text',
      mimeType: 'text/plain',
      data: text,
      name: file.name,
      sourceFormat: 'odt',
      sourceOrigin: 'local',
      summaryMeta: `ODT · ${wordCount.toLocaleString()} words`,
    };
  }

  // PowerPoint .pptx
  if (
    ext === 'pptx' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ) {
    const buffer = await file.arrayBuffer();
    const { text, slideCount, wordCount } = await parsePptxArchive(buffer);
    return {
      type: 'text',
      mimeType: 'text/plain',
      data: text,
      name: file.name,
      sourceFormat: 'pptx',
      sourceOrigin: 'local',
      summaryMeta: `${slideCount} slide${slideCount === 1 ? '' : 's'} · ${wordCount.toLocaleString()} words`,
    };
  }

  // Markdown / Plain Text / JSON / CSV
  if (
    ['md', 'markdown', 'txt', 'json', 'csv'].includes(ext) ||
    mime.startsWith('text/') ||
    mime === 'application/json'
  ) {
    const rawText = await file.text();
    const text = normalizeWhitespace(rawText);
    if (!text) {
      throw new Error('The text file contains no readable content.');
    }
    const wordCount = countWords(text);
    const sourceFormat: SourceFormat =
      ext === 'md' || ext === 'markdown'
        ? 'md'
        : ext === 'txt'
        ? 'txt'
        : 'other';

    return {
      type: 'text',
      mimeType: mime || 'text/plain',
      data: text,
      name: file.name,
      sourceFormat,
      sourceOrigin: 'local',
      summaryMeta: `${(ext || 'TXT').toUpperCase()} · ${wordCount.toLocaleString()} words`,
    };
  }

  throw new Error(
    `Unsupported file type ".${ext || 'unknown'}". Supported formats: PDF, DOCX, ODT, PPTX, MD, TXT, JSON, CSV, and images.`
  );
}

/**
 * Imports a publicly link-shared Google Doc (zero Firebase, zero OAuth) via the
 * domain-locked server route POST /api/sources/google-doc.
 */
export async function importGoogleDocFromUrl(url: string): Promise<ParsedAttachment> {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error('Please paste a Google Docs URL first.');
  }

  const response = await fetch('/api/sources/google-doc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: trimmed }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Could not import Google Doc (HTTP ${response.status}).`);
  }

  const content = typeof payload.content === 'string' ? normalizeWhitespace(payload.content) : '';
  if (!content) {
    throw new Error('The Google Doc appears to be empty.');
  }

  const wordCount = typeof payload.wordCount === 'number' ? payload.wordCount : countWords(content);
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Google Document';

  return {
    type: 'text',
    mimeType: 'text/plain',
    data: content,
    name: title,
    sourceFormat: 'gdoc',
    sourceOrigin: 'google_docs_url',
    summaryMeta: `Google Doc · ${wordCount.toLocaleString()} words`,
  };
}
