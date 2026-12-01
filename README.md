# XYZ Bank demo site with FAQ chat bot

| File | Purpose |
|---|---|
| `index.html` | Demo bank website. |
| `site.css` | Website styles (scoped under `.xyz`). |
| `FAQBot.js`, `FAQBot.css` | Chat bot bundle and styles. |
| `chat-launcher.js`, `chat-launcher.css` | Loads the bot, chat icon, floating chat window, fixes for `'NA'` config values. |

## Adding the bot to a page

```html
<link rel="stylesheet" href="FAQBot.css">
<link rel="stylesheet" href="chat-launcher.css">
...
<div id="chatwidget"></div>
<script src="chat-launcher.js" data-bot-script="FAQBot.js" data-open="click"></script>
```

- `data-open="click"`: the bot loads, calls its API and opens when the chat icon is clicked.
- `data-open="auto"`: the bot loads and opens on page load.
- Any element with `data-open-chat` (for example a "Chat with us" button) also opens the chat.

`FAQBot.js` expects React 19 as a global; `chat-launcher.js` loads it from jsDelivr before the bot.

## Hosting

Copy all files into one folder on the server. The bot API (`window.BotNextApi` in `FAQBot.js`)
must allow requests from the site's domain (CORS), otherwise the chat window will not open.
