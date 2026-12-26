const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Every value that goes into a page passes through this, whoever wrote it. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 36rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; line-height: 1.3; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: .3rem 1rem; }
  dt { font-weight: 600; } dd { margin: 0; overflow-wrap: anywhere; }
  button { font: inherit; padding: .5rem 1rem; margin: 0 .5rem .5rem 0; cursor: pointer; }
  label { display: block; margin: .3rem 0; }
  code { display: block; padding: .75rem; border: 1px solid; overflow-wrap: anywhere; user-select: all; }
  .note { border-left: 4px solid; padding-left: .75rem; }
`;

export interface PageOptions {
  readonly status?: number;
  /** Extra headers, such as cookies. The security headers below always win. */
  readonly headers?: Headers;
  /**
   * Where forms may post. Left out on the consent page, because browsers apply form-action to
   * the redirect that follows, and that goes to the client's own address.
   */
  readonly formAction?: "'self'" | "'none'";
}

/** `body` must already be escaped. No scripts are allowed on any page. */
export function htmlPage(title: string, body: string, options: PageOptions = {}): Response {
  const nonce = crypto.randomUUID();
  const headers = new Headers(options.headers);
  const policy = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
    ...(options.formAction ? [`form-action ${options.formAction}`] : []),
  ];
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", policy.join("; "));
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  // Not no-referrer: with that, browsers send "Origin: null" and the origin check would fail.
  headers.set("Referrer-Policy", "same-origin");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head>` +
      `<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    { status: options.status ?? 200, headers },
  );
}

export function messagePage(title: string, message: string, status: number, headers?: Headers): Response {
  return htmlPage(title, `<p>${escapeHtml(message)}</p>`, {
    status,
    formAction: "'none'",
    ...(headers ? { headers } : {}),
  });
}
