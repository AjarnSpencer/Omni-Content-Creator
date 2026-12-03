/**
 * Deterministic SVG Layout & Text Containment Engine
 * Ensures titles and infographic copy strictly stay inside their container boxes
 * and canvas boundaries across preview, SVG, PNG, ZIP, and video exports.
 */

const CJK_OR_WIDE_REGEX = /[\u2E80-\u9FFF\uAC00-\uD7AF\u3040-\u30FF\u0E00-\u0E7F\u0900-\u097F\u0F00-\u0FFF\u1780-\u17FF]/;

let cachedCanvasCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (cachedCanvasCtx !== undefined) return cachedCanvasCtx;
  if (typeof document === 'undefined') {
    cachedCanvasCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    cachedCanvasCtx = canvas.getContext('2d');
  } catch {
    cachedCanvasCtx = null;
  }
  return cachedCanvasCtx;
}

function parseLetterSpacing(textEl: Element, fontSize: number): number {
  const attr = textEl.getAttribute('letter-spacing');
  const styleAttr = textEl.getAttribute('style') || '';
  const styleMatch = styleAttr.match(/letter-spacing\s*:\s*([^;]+)/i);
  const raw = (attr || (styleMatch ? styleMatch[1] : '')).trim();
  if (!raw || raw === 'normal') return 0;
  if (raw.endsWith('em')) {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n * fontSize : 0;
  }
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

function measureTextWidth(
  text: string,
  fontSize: number,
  fontStack: string,
  fontWeight: string = '700',
  letterSpacing: number = 0
): number {
  const normalized = text || '';
  if (!normalized) return 0;

  const extraSpacing = letterSpacing > 0 && normalized.length > 1
    ? (normalized.length - 1) * letterSpacing
    : 0;

  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `${fontWeight} ${fontSize}px ${fontStack}`;
    // 1.07 safety buffer guards against subtle webfont metric shifts vs fallback faces
    return (ctx.measureText(normalized).width + extraSpacing) * 1.07;
  }

  // Fallback width estimator when running outside DOM canvas
  let units = 0;
  for (const ch of normalized) {
    if (CJK_OR_WIDE_REGEX.test(ch)) {
      units += 1.02;
    } else if (ch === ' ') {
      units += 0.34;
    } else if ('MW@#%&'.includes(ch)) {
      units += 0.92;
    } else if ('ilI1|.,!;\':'.includes(ch)) {
      units += 0.34;
    } else if (ch >= 'A' && ch <= 'Z') {
      units += 0.72;
    } else {
      units += 0.58;
    }
  }
  return (units * fontSize + extraSpacing) * 1.07;
}

function parseNumericAttr(el: Element, attr: string, fallback: number): number {
  const raw = el.getAttribute(attr);
  if (!raw) return fallback;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFontSize(textEl: Element, fallback: number = 28): number {
  const attr = textEl.getAttribute('font-size');
  if (attr) {
    const n = parseFloat(attr);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const styleAttr = textEl.getAttribute('style') || '';
  const match = styleAttr.match(/font-size\s*:\s*([\d.]+)/i);
  if (match) {
    const n = parseFloat(match[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const firstTspan = textEl.querySelector('tspan');
  if (firstTspan) {
    const tAttr = firstTspan.getAttribute('font-size');
    if (tAttr) {
      const n = parseFloat(tAttr);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return fallback;
}

function setFontSize(textEl: Element, size: number) {
  const rounded = Math.max(14, Math.round(size));
  textEl.setAttribute('font-size', String(rounded));
  const styleAttr = textEl.getAttribute('style');
  if (styleAttr && /font-size\s*:/i.test(styleAttr)) {
    textEl.setAttribute('style', styleAttr.replace(/font-size\s*:\s*[^;]+/i, `font-size: ${rounded}px`));
  }
  const tspans = textEl.querySelectorAll('tspan');
  tspans.forEach((ts) => {
    if (ts.hasAttribute('font-size')) {
      ts.setAttribute('font-size', String(rounded));
    }
  });
}

function splitLongTokenByChar(
  token: string,
  fontSize: number,
  maxWidth: number,
  fontStack: string,
  letterSpacing: number = 0
): string[] {
  const result: string[] = [];
  let current = '';
  for (const ch of Array.from(token)) {
    const candidate = current + ch;
    if (current && measureTextWidth(candidate, fontSize, fontStack, '700', letterSpacing) > maxWidth) {
      result.push(current);
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current) result.push(current);
  return result;
}

function wrapTextToWidth(
  text: string,
  fontSize: number,
  maxWidth: number,
  fontStack: string,
  letterSpacing: number = 0
): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  if (measureTextWidth(cleaned, fontSize, fontStack, '700', letterSpacing) <= maxWidth) {
    return [cleaned];
  }

  const hasSpaces = /\s/.test(cleaned);
  if (!hasSpaces) {
    return splitLongTokenByChar(cleaned, fontSize, maxWidth, fontStack, letterSpacing);
  }

  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measureTextWidth(candidate, fontSize, fontStack, '700', letterSpacing) <= maxWidth) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        current = '';
      }
      if (measureTextWidth(word, fontSize, fontStack, '700', letterSpacing) > maxWidth) {
        const pieces = splitLongTokenByChar(word, fontSize, maxWidth, fontStack, letterSpacing);
        lines.push(...pieces.slice(0, -1));
        current = pieces[pieces.length - 1] || '';
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

function splitIntoTwoBalancedLines(text: string): [string, string] | null {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  if (words.length < 2) return null;

  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const left = words.slice(0, i).join(' ');
    const right = words.slice(i).join(' ');
    const diff = Math.abs(left.length - right.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return [words.slice(0, bestIdx).join(' '), words.slice(bestIdx).join(' ')];
}

interface RectBox {
  el: Element;
  x: number;
  y: number;
  w: number;
  h: number;
}

function extractLinesFromTextElement(textEl: Element): string[] {
  const tspans = Array.from(textEl.querySelectorAll('tspan'));
  if (tspans.length > 0) {
    const rawLines = tspans
      .map((ts) => (ts.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (rawLines.length > 0) return rawLines;
  }
  const raw = (textEl.textContent || '').trim();
  if (!raw) return [];
  return raw
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * Enforces strict mathematical containment of all <rect> containers and <text>/<tspan> blocks
 * inside the SVG canvas so titles and body lines never clip or overflow their borders.
 */
export function enforceSvgContainment(
  svgElement: Element,
  fallbackWidth: number,
  fallbackHeight: number,
  fontStack: string = "'Cinzel', 'Inter', sans-serif"
): void {
  const doc = svgElement.ownerDocument;
  if (!doc) return;

  // Parse viewBox dimensions
  let vbW = fallbackWidth;
  let vbH = fallbackHeight;
  const viewBox = svgElement.getAttribute('viewBox');
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      vbW = parts[2];
      vbH = parts[3];
    }
  } else {
    svgElement.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`);
  }

  // Prevent visual bleed outside SVG viewport
  svgElement.setAttribute('overflow', 'hidden');

  const outerMarginX = Math.max(44, Math.round(vbW * 0.04));
  const outerMarginY = Math.max(36, Math.round(vbH * 0.03));
  const maxContainerWidth = vbW - outerMarginX * 2;

  // 1. Collect and clamp container rects
  const rectBoxes: RectBox[] = [];
  const allRects = Array.from(svgElement.querySelectorAll('rect'));
  for (const rect of allRects) {
    let x = parseNumericAttr(rect, 'x', outerMarginX);
    let y = parseNumericAttr(rect, 'y', outerMarginY);
    let w = parseNumericAttr(rect, 'width', maxContainerWidth);
    let h = parseNumericAttr(rect, 'height', 120);

    // Skip full-bleed background/tint rects if present
    if (w >= vbW * 0.96 && h >= vbH * 0.96) {
      continue;
    }

    if (w > maxContainerWidth) {
      w = maxContainerWidth;
    }
    if (x < outerMarginX) {
      x = outerMarginX;
    }
    if (x + w > vbW - outerMarginX) {
      x = Math.max(outerMarginX, vbW - outerMarginX - w);
      if (x + w > vbW - outerMarginX) {
        w = vbW - outerMarginX - x;
      }
    }
    if (y < outerMarginY) {
      y = outerMarginY;
    }
    if (y + h > vbH - outerMarginY) {
      h = Math.max(64, vbH - outerMarginY - y);
    }

    rect.setAttribute('x', String(Math.round(x)));
    rect.setAttribute('y', String(Math.round(y)));
    rect.setAttribute('width', String(Math.round(w)));
    rect.setAttribute('height', String(Math.round(h)));

    rectBoxes.push({ el: rect, x, y, w, h });
  }

  // 2. Process all <text> elements for strict containment and clean wrapping
  const textElements = Array.from(svgElement.querySelectorAll('text'));
  if (textElements.length === 0) return;

  // Identify top-most / largest title text
  let primaryTitleEl: Element | null = null;
  let bestTitleScore = -Infinity;
  for (const textEl of textElements) {
    const fs = parseFontSize(textEl, 24);
    const ty = parseNumericAttr(textEl, 'y', vbH);
    // Prefer top-quarter large text as the title
    const score = fs * 2 - ty * 0.08;
    if (ty < vbH * 0.35 && score > bestTitleScore) {
      bestTitleScore = score;
      primaryTitleEl = textEl;
    }
  }

  // Track vertical rect usage so multi-text containers expand cleanly
  const rectRequiredBottom = new Map<Element, number>();

  for (const textEl of textElements) {
    const rawLines = extractLinesFromTextElement(textEl);
    if (rawLines.length === 0) continue;

    let fontSize = parseFontSize(textEl, 26);
    const tx = parseNumericAttr(textEl, 'x', vbW / 2);
    const ty = parseNumericAttr(textEl, 'y', outerMarginY + fontSize + 24);
    const anchor = (textEl.getAttribute('text-anchor') || 'start').toLowerCase();
    const isTitle = textEl === primaryTitleEl || (fontSize >= 44 && ty < vbH * 0.3);

    // Find enclosing container rect
    let container: RectBox | undefined;
    const parentGroup = textEl.parentElement;
    if (parentGroup && parentGroup.tagName.toLowerCase() === 'g') {
      const siblingRect = parentGroup.querySelector('rect');
      if (siblingRect) {
        container = rectBoxes.find((b) => b.el === siblingRect);
      }
    }
    if (!container) {
      container = rectBoxes.find(
        (b) => ty >= b.y - 24 && ty <= b.y + b.h + 24 && tx >= b.x - 40 && tx <= b.x + b.w + 40
      );
    }

    const boxX = container ? container.x : outerMarginX;
    const boxW = container ? container.w : maxContainerWidth;
    const padX = Math.max(40, Math.round(boxW * 0.045));
    const innerLeft = boxX + padX;
    const innerRight = boxX + boxW - padX;
    const maxInnerWidth = Math.max(180, innerRight - innerLeft);

    const letterSpacing = parseLetterSpacing(textEl, fontSize);
    let finalLines: string[] = [];

    if (isTitle) {
      const fullTitle = rawLines.join(' ').replace(/\s+/g, ' ').trim();
      const singleLineWidth = measureTextWidth(fullTitle, fontSize, fontStack, '700', letterSpacing);

      if (singleLineWidth <= maxInnerWidth) {
        finalLines = [fullTitle];
      } else {
        // Attempt gentle font-size fit on 1 line first (keeps concise titles crisp and single-line)
        const minSingleLineSize = Math.max(32, Math.round(fontSize * 0.72));
        const scaledSingleSize = Math.floor(fontSize * (maxInnerWidth / singleLineWidth) * 0.96);

        if (scaledSingleSize >= minSingleLineSize) {
          fontSize = scaledSingleSize;
          finalLines = [fullTitle];
        } else {
          // Fit cleanly onto at most 2 balanced lines
          const split = splitIntoTwoBalancedLines(fullTitle);
          if (split) {
            finalLines = [split[0], split[1]];
          } else {
            finalLines = wrapTextToWidth(fullTitle, fontSize, maxInnerWidth, fontStack, letterSpacing).slice(0, 2);
          }
          const widest = Math.max(
            ...finalLines.map((l) => measureTextWidth(l, fontSize, fontStack, '700', letterSpacing))
          );
          if (widest > maxInnerWidth) {
            fontSize = Math.max(24, Math.floor(fontSize * (maxInnerWidth / widest) * 0.95));
          }
        }
      }
    } else {
      // Body & subheader lines: wrap strictly to container inner width
      for (const line of rawLines) {
        const wrapped = wrapTextToWidth(line, fontSize, maxInnerWidth, fontStack, letterSpacing);
        finalLines.push(...wrapped);
      }

      // Final width check in case of unbreakable long token or extreme font size
      const widest = Math.max(
        ...finalLines.map((l) => measureTextWidth(l, fontSize, fontStack, '700', letterSpacing))
      );
      if (widest > maxInnerWidth) {
        fontSize = Math.max(16, Math.floor(fontSize * (maxInnerWidth / widest) * 0.95));
      }
    }

    setFontSize(textEl, fontSize);

    // Compute safe horizontal anchor position
    let safeX = tx;
    if (anchor === 'middle') {
      safeX = boxX + boxW / 2;
    } else if (anchor === 'end') {
      safeX = innerRight;
    } else {
      // Clamp left-aligned text cleanly within container padding
      safeX = Math.max(innerLeft, Math.min(tx, innerLeft + 32));
    }
    textEl.setAttribute('x', String(Math.round(safeX)));

    // Compute safe vertical starting baseline
    const lineHeight = Math.round(fontSize * (isTitle ? 1.22 : 1.35));
    let safeY = ty;
    if (container) {
      const minBaseline = container.y + Math.max(36, Math.round(fontSize * 1.15));
      if (safeY < minBaseline) {
        safeY = minBaseline;
      }
      // Vertically center pure single-text title boxes when title sits alone inside its rect
      if (isTitle && finalLines.length <= 2) {
        const siblingTexts = textElements.filter(
          (other) =>
            other !== textEl &&
            parseNumericAttr(other, 'y', -1) >= container!.y &&
            parseNumericAttr(other, 'y', -1) <= container!.y + container!.h
        );
        if (siblingTexts.length === 0) {
          const totalTextH = fontSize + (finalLines.length - 1) * lineHeight;
          const neededBoxH = Math.max(container.h, totalTextH + 64);
          if (neededBoxH > container.h && container.y + neededBoxH <= vbH - outerMarginY) {
            container.h = neededBoxH;
            container.el.setAttribute('height', String(Math.round(container.h)));
          }
          safeY = Math.round(container.y + (container.h - totalTextH) / 2 + fontSize * 0.82);
        }
      }
    } else {
      safeY = Math.max(outerMarginY + fontSize, Math.min(safeY, vbH - outerMarginY - lineHeight * finalLines.length));
    }
    textEl.setAttribute('y', String(Math.round(safeY)));

    // Rebuild child <tspan> lines cleanly
    while (textEl.firstChild) {
      textEl.removeChild(textEl.firstChild);
    }

    finalLines.forEach((lineStr, idx) => {
      const tspan = doc.createElementNS('http://www.w3.org/2000/svg', 'tspan');
      tspan.setAttribute('x', String(Math.round(safeX)));
      tspan.setAttribute('dy', idx === 0 ? '0' : String(lineHeight));
      tspan.textContent = lineStr;
      textEl.appendChild(tspan);
    });

    // Track bottom extent so container <rect> expands if wrapping increased height
    if (container) {
      const bottomY = safeY + (finalLines.length - 1) * lineHeight + Math.round(fontSize * 0.35) + 32;
      const prevBottom = rectRequiredBottom.get(container.el) || container.y + container.h;
      if (bottomY > prevBottom) {
        rectRequiredBottom.set(container.el, bottomY);
      }
    }
  }

  // 3. Expand any container rects that need extra breathing room for wrapped text
  for (const box of rectBoxes) {
    const reqBottom = rectRequiredBottom.get(box.el);
    if (reqBottom && reqBottom > box.y + box.h) {
      const maxAllowedBottom = vbH - outerMarginY;
      const newHeight = Math.min(reqBottom, maxAllowedBottom) - box.y;
      if (newHeight > box.h) {
        box.h = newHeight;
        box.el.setAttribute('height', String(Math.round(box.h)));
      }
    }
  }
}
