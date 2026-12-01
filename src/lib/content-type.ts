// File types for generated Site files. Live evidence 2026-12-01: assets were
// uploaded with no type, the published Worker sent no Content-Type, and the
// Site Address gateway adds `x-content-type-options: nosniff`, so browsers
// showed every page as source text and refused the stylesheet. workers.dev
// previews looked fine only because the browser guessed.

const BY_EXTENSION: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  pdf: "application/pdf",
};

/** A path whose last segment has no extension is a page ("/", "/about"). An
 *  unrecognised extension gets null: nothing is guessed. */
export function contentTypeForPath(path: string): string | null {
  const last = path.split(/[?#]/)[0].split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  if (dot < 0) return BY_EXTENSION.html;
  const extension = last.slice(dot + 1).toLowerCase();
  return Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension] : null;
}
