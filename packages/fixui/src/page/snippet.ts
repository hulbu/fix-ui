/** Pure string builders for the dev-only loader injected into the app's layout. */

export const CHIP_TEXT = "fix-ui is off — run /fix open";

export const HTML_START = "<!-- fix-ui-start -->";
export const HTML_END = "<!-- fix-ui-end -->";
export const JSX_START = "{/* fix-ui-start */}";
export const JSX_END = "{/* fix-ui-end */}";

/** The loader as plain JS: load the picker from the helper, show a chip if it is not running. */
function loader(port: number, token: string): string {
  const src = `http://127.0.0.1:${port}/page.js?token=${encodeURIComponent(token)}`;
  return [
    "(function(){",
    "if(window.__fixUiLoader)return;window.__fixUiLoader=true;",
    "var s=document.createElement('script');",
    `s.src=${JSON.stringify(src)};`,
    "s.onerror=function(){",
    "var c=document.createElement('div');",
    `c.textContent=${JSON.stringify(CHIP_TEXT)};`,
    "c.style.cssText='position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:8px 12px;border-radius:8px;background:#1f2937;color:#fff;font:13px/1.3 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3)';",
    "document.body.appendChild(c);",
    "};",
    "document.body.appendChild(s);",
    "})();",
  ].join("");
}

export function htmlSnippet(port: number, token: string): string {
  return `${HTML_START}\n<script>${loader(port, token)}</script>\n${HTML_END}`;
}

export function jsxSnippet(port: number, token: string): string {
  const html = JSON.stringify(loader(port, token));
  return [
    JSX_START,
    `{process.env.NODE_ENV === "development" && (<script dangerouslySetInnerHTML={{ __html: ${html} }} />)}`,
    JSX_END,
  ].join("\n");
}
