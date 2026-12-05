import { translate, type Language } from "../i18n/index.js";

const results = {
  googleLinked: { icon: "✓", detail: "googleLinkedDetail", success: true },
  googleCancelled: { icon: "–", detail: "googleCancelledDetail", success: false },
  googleExpired: { icon: "↻", detail: "googleTryAgain", success: false },
  googleError: { icon: "!", detail: "googleTryAgain", success: false },
} as const;

export function resultPage(language: Language, message: keyof typeof results, botUsername?: string) {
  const result = results[message];
  const title = translate(language, message);
  const heading = translate(language, "googleMenu");
  const telegram = botUsername && /^[a-z\d_]+$/i.test(botUsername) ? `https://t.me/${botUsername}` : "https://telegram.org/";

  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading} · Modeus</title>
  <style>
    :root {
      color-scheme: light dark;
      font: 16px/1.55 system-ui, sans-serif;
      color: #17213a;
      background: #edf2fb;
      --paper: #fff;
      --muted: #4a5873;
      --line: #dce5f4;
      --accent: #244bc0;
      --success-bg: #ddf6e8;
      --success-fg: #13613c;
      --warning-bg: #fff0d6;
      --warning-fg: #804600;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        color: #eff3ff;
        background: #101525;
        --paper: #192139;
        --muted: #b6c3e0;
        --line: #34415f;
        --accent: #3156ce;
        --success-bg: #193b32;
        --success-fg: #abefd0;
        --warning-bg: #422e19;
        --warning-fg: #ffe0aa;
      }
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      min-height: 100vh;
      min-height: 100svh;
      margin: 0;
      padding: 1.25rem;
      display: grid;
      place-items: center;
    }
    main {
      width: min(100%, 30rem);
      padding: clamp(1.5rem, 6vw, 2.75rem);
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 1.75rem;
      box-shadow: 0 1.25rem 3.75rem #1019361a;
    }
    header {
      padding-bottom: 1.25rem;
      border-bottom: 1px solid var(--line);
      color: var(--muted);
      font-size: .9rem;
    }
    .status {
      margin-top: 1.6rem;
      display: grid;
      place-items: center;
      width: 3.5rem;
      height: 3.5rem;
      border-radius: 1.15rem;
      background: var(--warning-bg);
      color: var(--warning-fg);
      font-size: 1.75rem;
      font-weight: 700;
    }
    .success { background: var(--success-bg); color: var(--success-fg); }
    h1 { margin: 1rem 0 .6rem; font-size: clamp(1.65rem, 6vw, 2.2rem); line-height: 1.15; }
    p { margin: 0; color: var(--muted); }
    a {
      display: inline-flex;
      align-items: center;
      gap: .75rem;
      margin-top: 1.6rem;
      padding: .8rem 1rem;
      border-radius: .8rem;
      background: var(--accent);
      color: white;
      font-weight: 650;
      text-decoration: none;
    }
    a:hover { filter: brightness(1.12); }
    a:focus-visible { outline: 2px solid currentColor; outline-offset: -5px; }
  </style>
</head>
<body>
  <main>
    <header><strong>Modeus</strong> · ${heading}</header>
    <div class="status${result.success ? " success" : ""}" aria-hidden="true">${result.icon}</div>
    <h1>${title}</h1>
    <p>${translate(language, result.detail)}</p>
    <a href="${telegram}">${translate(language, "googleReturn")} <span aria-hidden="true">↗</span></a>
  </main>
</body>
</html>`;
}
