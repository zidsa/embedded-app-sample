/** Minimal server-rendered pages for install results and refusals (no scripts). */
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f7f5fb;color:#26222e;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #e2daee;border-radius:14px;padding:32px 36px;max-width:560px;margin:16px}
h1{font-size:22px;color:#3b1e54;margin:0 0 12px}pre{white-space:pre-wrap;background:#f4effb;padding:12px;border-radius:8px;font-size:12px}
code{background:#f4effb;padding:1px 5px;border-radius:4px}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;
}
