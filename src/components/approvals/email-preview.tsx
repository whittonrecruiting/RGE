"use client";

import { useLayoutEffect, useRef, useState } from "react";

// The preview frame's look. The same rules style the hidden measuring copy below, so both lay out alike.
const FONT = "15px/1.5 Arial, Helvetica, sans-serif";
const FRAME_CSS = `html,body{margin:0;padding:0;background:#fff;color:#1a1a1a;font:${FONT};overflow-wrap:anywhere}p{margin:0 0 12px}img{max-width:100%}`;

/** The stored email HTML (from emailHtml()) wrapped in a white page. The email itself is unchanged. */
export function frameDocument(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${FRAME_CSS}</style></head><body>${html}</body></html>`;
}

const BLOCK = new Set(["p", "div", "table", "tbody", "thead", "tr", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "center", "section"]);
const SKIP = new Set(["script", "style", "head", "title", "meta", "link", "iframe", "object", "embed", "noscript", "template"]);
const DEFAULT_IMAGE_HEIGHT = 48;

function size(value: string | null, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 400) : fallback;
}

/**
 * Copies the parsed email into plain elements with no attributes at all (no handlers, no links, no
 * styles), so the copy can be laid out in this page safely to measure its height. DOMParser output
 * is inert: nothing in it runs or loads. Images become empty boxes of their stated size.
 */
function inertCopy(from: Node, to: HTMLElement) {
  for (const node of Array.from(from.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      to.appendChild(document.createTextNode(node.textContent ?? ""));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (SKIP.has(tag)) continue;
    if (tag === "br") {
      to.appendChild(document.createElement("br"));
      continue;
    }
    if (tag === "img") {
      const box = document.createElement("span");
      box.style.display = "inline-block";
      box.style.height = `${size(el.getAttribute("height"), DEFAULT_IMAGE_HEIGHT)}px`;
      box.style.width = `${size(el.getAttribute("width"), 1)}px`;
      box.style.maxWidth = "100%";
      to.appendChild(box);
      continue;
    }
    const copy = document.createElement(tag === "p" ? "p" : BLOCK.has(tag) ? "div" : "span");
    inertCopy(el, copy);
    to.appendChild(copy);
  }
}

/**
 * The email as the recipient sees it, on white: To, Subject, then the HTML in a sandboxed frame
 * (sandbox="" so nothing in a signature can run or reach this page). Because the sandboxed frame
 * cannot be read from here, its height comes from a hidden, attribute-free copy of the same HTML
 * laid out at the same width. If the copy comes out short (for example an image with no stated
 * height), the frame scrolls inside rather than cutting the email off.
 */
export function EmailPreview({ to, subject, html }: { to: string; subject: string; html: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(360);

  useLayoutEffect(() => {
    const box = wrap.current;
    const m = measure.current;
    if (!box || !m) return;
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const run = () => {
      m.replaceChildren();
      inertCopy(parsed.body, m);
      // The last paragraph's bottom margin stays inside the frame too.
      setHeight(Math.ceil(m.scrollHeight) + 16);
    };
    run();
    const ro = new ResizeObserver(run);
    ro.observe(box);
    return () => ro.disconnect();
  }, [html]);

  return (
    <div data-testid="email-preview" className="min-w-0 rounded-xl bg-white p-4 text-[#1a1a1a] md:p-6">
      <div className="border-b border-[#e5e5e0] pb-3 text-sm">
        <p className="[overflow-wrap:anywhere]">
          <span className="font-semibold">To:</span> {to}
        </p>
        <p className="[overflow-wrap:anywhere]">
          <span className="font-semibold">Subject:</span> {subject}
        </p>
      </div>
      <div ref={wrap} className="relative mt-3 min-w-0">
        <iframe
          title={`Email to ${to}`}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={frameDocument(html)}
          className="block w-full border-0 bg-white"
          style={{ height }}
        />
        <div
          ref={measure}
          aria-hidden="true"
          className="pointer-events-none invisible absolute inset-x-0 top-0 [overflow-wrap:anywhere] [&_p]:mt-0 [&_p]:mb-3"
          style={{ font: FONT, color: "#1a1a1a" }}
        />
      </div>
    </div>
  );
}
