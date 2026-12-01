# XYZ Bank demo site with FAQ chat bot

All files sit in one folder, so they can be uploaded to Azure Repos in a single "Upload file(s)" step.

| File | Purpose |
|---|---|
| `index.html` | Demo bank website. |
| `site.css` | Website styles (scoped under `.xyz`). |
| `fonts.css` | Embedded fonts: Plus Jakarta Sans (site) and Poppins (bot). |
| `FAQBot.js`, `FAQBot.css` | Chat bot bundle and styles. |
| `chat-launcher.js`, `chat-launcher.css` | Loads the bot, chat icon, floating chat window, fixes for `'NA'` config values. |
| `react-19.2.4.min.js` | React 19 as globals (required by `FAQBot.js`); jsDelivr is only a fallback. |
| `Dockerfile`, `nginx.conf.template`, `.dockerignore` | Container image (nginx, non-root, port 8080). |
| `FONT-LICENSES.txt` | Font licences (SIL Open Font License 1.1). |

## Adding the bot to a page

```html
<link rel="stylesheet" href="FAQBot.css">
<link rel="stylesheet" href="chat-launcher.css">
<link rel="stylesheet" href="fonts.css">
...
<div id="chatwidget"></div>
<script src="chat-launcher.js" data-bot-script="FAQBot.js" data-open="click"></script>
```

- `data-open="click"`: the bot loads, calls its API and opens when the chat icon is clicked.
- `data-open="auto"`: the bot loads and opens on page load.
- Any element with `data-open-chat` (for example a "Chat with us" button) also opens the chat.

## Docker

```bash
docker build -t xyzbank-faqbot .
docker run -p 8080:8080 xyzbank-faqbot
```

Open http://localhost:8080. The container listens on `$PORT` (default 8080, as Cloud Run expects),
runs as a non-root user and has a health check at `/healthz`.

In an Azure Pipeline, point the Docker task at this folder:

```yaml
- task: Docker@2
  inputs:
    command: buildAndPush
    Dockerfile: 'Digital Lead/Dockerfile'
    buildContext: 'Digital Lead'
```

When adding a new file to the site, also add it to the `COPY` list in the `Dockerfile`.

## Hosting without Docker

Copy all files into one folder on the server. The bot API (`window.BotNextApi` in `FAQBot.js`)
must allow requests from the site's domain (CORS), otherwise the chat window will not open.
