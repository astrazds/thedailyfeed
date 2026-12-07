import DOMPurify from "dompurify";
import { Parser } from "htmlparser2";
import { FEED_CONTENT_SANITIZER_CONFIG } from "../../lib/feed-content-sanitizer-policy";
import {
  normalizeEmbeddedHeadingLevels,
  normalizeFeedContentAttributes,
  normalizeFeedContentDirection,
  normalizeFeedContentLanguage,
  normalizeSanitizedFeedContent,
} from "../../lib/feed-content-normalization";
import type { FeedItem } from "../../lib/types";
import type { PreparedArticle } from "./contracts";

type ContentNode =
  | { kind: "text"; value: string }
  | {
      kind: "element";
      tag: string;
      attributes: Record<string, string>;
      children: ContentNode[];
    };
type Frame = { children: ContentNode[] | null };
const allowedTags = new Set(FEED_CONTENT_SANITIZER_CONFIG.ALLOWED_TAGS);
const allowedAttributes = new Set(FEED_CONTENT_SANITIZER_CONFIG.ALLOWED_ATTR);
const droppedTags = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "noscript",
  "video",
  "audio",
  "canvas",
  "table",
  "head",
  "form",
  "input",
  "button",
]);
const emptyArticle: PreparedArticle = {
  full: "",
  preview: "",
  truncated: false,
};
const MAX_ARTICLE_HTML_BYTES = 128 * 1024;
const MAX_NODES = 4000;
const MAX_DEPTH = 40;
const PREVIEW_LENGTH = 600;
const MAX_PLAIN_DESCRIPTION_CHARACTERS = 16 * 1024;

export type DisplayedArticle = PreparedArticle & { kind: "rich" | "plain" };

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character]!,
  );
}

function serialize(nodes: ContentNode[]): string {
  return nodes
    .map((node) => {
      if (node.kind === "text") return escapeHtml(node.value);
      const attributes = Object.entries(node.attributes)
        .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
        .join("");
      const start = `<${node.tag}${attributes}>`;
      return node.tag === "img" || node.tag === "br"
        ? start
        : `${start}${serialize(node.children)}</${node.tag}>`;
    })
    .join("");
}

function boundArticle(html: string, baseUrl: string): PreparedArticle {
  if (
    html.length > MAX_ARTICLE_HTML_BYTES ||
    new TextEncoder().encode(html).byteLength > MAX_ARTICLE_HTML_BYTES
  ) {
    return emptyArticle;
  }
  const root: ContentNode[] = [];
  const frames: Frame[] = [{ children: root }];
  const headings: Extract<ContentNode, { kind: "element" }>[] = [];
  let nodeCount = 0;
  function countNode() {
    if (++nodeCount > MAX_NODES) throw new Error("Article node limit");
  }
  try {
    const parser = new Parser(
      {
        onopentag(tag, sourceAttributes) {
          countNode();
          if (frames.length > MAX_DEPTH) throw new Error("Article depth limit");
          const parent = frames[frames.length - 1].children;
          if (!parent || droppedTags.has(tag)) {
            frames.push({ children: null });
            return;
          }
          if (!allowedTags.has(tag)) {
            frames.push({ children: parent });
            return;
          }
          const filtered = Object.fromEntries(
            Object.entries(sourceAttributes).filter(([name]) =>
              allowedAttributes.has(name),
            ),
          );
          const attributes = normalizeFeedContentAttributes(
            tag,
            filtered,
            baseUrl,
          );
          if (!attributes) {
            frames.push({ children: null });
            return;
          }
          if ("lang" in attributes) {
            const language = normalizeFeedContentLanguage(attributes.lang);
            if (language) attributes.lang = language;
            else delete attributes.lang;
          }
          if ("dir" in attributes) {
            const direction = normalizeFeedContentDirection(attributes.dir);
            if (direction) attributes.dir = direction;
            else delete attributes.dir;
          }
          const node: Extract<ContentNode, { kind: "element" }> = {
            kind: "element",
            tag,
            attributes,
            children: [],
          };
          parent.push(node);
          if (/^h[1-6]$/.test(tag)) headings.push(node);
          frames.push({ children: node.children });
        },
        onclosetag() {
          if (frames.length > 1) frames.pop();
        },
        ontext(value) {
          const children = frames[frames.length - 1].children;
          const previous = children?.at(-1);
          if (previous?.kind === "text") {
            previous.value += value;
            return;
          }
          countNode();
          children?.push({ kind: "text", value });
        },
        oncomment() {
          countNode();
        },
      },
      { decodeEntities: true },
    );
    parser.end(html);
  } catch {
    return emptyArticle;
  }
  const levels = normalizeEmbeddedHeadingLevels(
    headings.map((node) => Number(node.tag[1])),
  );
  headings.forEach((node, index) => {
    node.tag = `h${levels[index]}`;
  });
  let characters = 0;
  let visible = false;
  function countText(nodes: ContentNode[]) {
    for (const node of nodes) {
      if (node.kind === "text") {
        characters += Array.from(node.value).length;
        if (/\S/.test(node.value)) visible = true;
      } else {
        if (node.tag === "img") visible = true;
        countText(node.children);
      }
    }
  }
  countText(root);
  if (!visible) return emptyArticle;
  const full = serialize(root);
  if (characters <= PREVIEW_LENGTH)
    return { full, preview: full, truncated: false };
  let remaining = PREVIEW_LENGTH;
  function truncate(nodes: ContentNode[]): ContentNode[] {
    const result: ContentNode[] = [];
    for (const node of nodes) {
      if (remaining <= 0) break;
      if (node.kind === "text") {
        const characters = Array.from(node.value);
        const taken = characters.slice(0, remaining);
        remaining -= taken.length;
        let value = taken.join("");
        if (characters.length > taken.length) {
          const boundary = Math.max(
            value.lastIndexOf(" "),
            value.lastIndexOf("\n"),
            value.lastIndexOf("\t"),
          );
          if (boundary > 0) value = value.slice(0, boundary);
          value = value.trimEnd();
        }
        result.push({
          kind: "text",
          value: value + (remaining === 0 ? "…" : ""),
        });
      } else {
        result.push({ ...node, children: truncate(node.children) });
      }
    }
    return result;
  }
  return { full, preview: serialize(truncate(root)), truncated: true };
}

export function prepareArticle(html: string, baseUrl: string): PreparedArticle {
  const purify = articlePurifier();
  if (typeof document === "undefined" || !purify) return emptyArticle;
  if (
    html.length > MAX_ARTICLE_HTML_BYTES ||
    new TextEncoder().encode(html).byteLength > MAX_ARTICLE_HTML_BYTES
  ) {
    return emptyArticle;
  }
  try {
    const sanitized = purify.sanitize(html, { ...FEED_CONTENT_SANITIZER_CONFIG, RETURN_DOM_FRAGMENT: true });
    if (!sanitized) return emptyArticle;
    const root = document.implementation.createHTMLDocument("").createElement("div");
    root.append(sanitized);
    normalizeSanitizedFeedContent(root, baseUrl);
    return boundArticle(root.innerHTML, baseUrl);
  } catch {
    return emptyArticle;
  }
}

export function prepareArticleDisplay({
  contentHtml,
  description,
  link,
}: Pick<FeedItem, "contentHtml" | "description" | "link">): DisplayedArticle {
  if (contentHtml) {
    const rich = prepareArticle(contentHtml, link);
    if (rich.full) return { kind: "rich", ...rich };
  }
  if (!description?.trim()) return { kind: "plain", ...emptyArticle };
  if (!contentHtml && description.length <= MAX_ARTICLE_HTML_BYTES) {
    const { full } = prepareArticle(`<p>${escapeHtml(description)}</p>`, link);
    if (full) return { kind: "plain", full, preview: full, truncated: false };
  }
  const prefix: string[] = [];
  for (const character of description) {
    if (prefix.length === MAX_PLAIN_DESCRIPTION_CHARACTERS) {
      prefix.push("…");
      break;
    }
    prefix.push(character);
  }
  const { full } = prepareArticle(`<p>${escapeHtml(prefix.join(""))}</p>`, link);
  return { kind: "plain", full, preview: full, truncated: false };
}

function articlePurifier(): Pick<typeof DOMPurify, "sanitize"> | null {
  if (typeof DOMPurify.sanitize === "function") return DOMPurify;
  if (typeof window === "undefined") return null;
  const created = (DOMPurify as unknown as (view: Window) => typeof DOMPurify)(window);
  return typeof created.sanitize === "function" ? created : null;
}
