# TOS Guardian

TOS Guardian is a browser extension for Chrome and Microsoft Edge that uses AI to summarize terms of service and privacy policies. When it recognizes an agreement or sign-up action, it can pause it and show what it found before you decide whether to continue.

## What It Does

The summary can include a bottom line, a risk rating, and an analysis confidence score. Depending on the documents the extension can read, it can highlight:

- What personal information the site collects, shares, or sells
- Available opt-out choices and any steps or links the extension finds
- Automatic renewal and billing terms
- How to request deletion of your data
- Other important terms, such as binding arbitration or account termination

## Installation

1. Clone this repository or download and extract the source ZIP.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Turn on **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`.
4. Open the extension’s **Options**, choose an AI provider, and click **Save Settings**.

For a packaged copy, run `npm run build` from the repository root and select the resulting `dist` folder in step 3. Firefox is currently unsupported.

## AI Providers

| Provider | How the extension reaches it |
|---|---|
| Anthropic (Claude, selected by default) | Hosted TOS Guardian proxy |
| OpenAI (GPT) | Hosted TOS Guardian proxy |
| Ollama (`llama3`) | Local Ollama server |

Cloud providers use API keys managed by the hosted proxy. To use Ollama, start it on your machine, run `ollama pull llama3`, and select **Ollama (Local)** in the extension. The default Ollama base URL is `http://localhost:11434`.

## How It Works

1. The extension looks for legal documents using known site links and links it discovers. It can render pages in a background tab or use the hosted proxy to retrieve them.
2. It can reuse a shared analysis after checking a cache result against freshly fetched legal text.
3. For a fresh analysis, the model summarizes the retrieved text. The critic checks how well the source supports the summary, and the evaluator scores the result. Some cloud analyses can be retried with a stronger model.

## Privacy and Security

- Cloud analysis sends retrieved legal text through the hosted proxy to the selected provider. With Ollama selected, the extension can still contact the proxy for document retrieval and shared cache checks. Cache checks can include retrieved legal text.
- **Send anonymous site reports** is off by default. If enabled, reports can include the site domain, document links with query strings removed, and analysis metadata. This setting controls community reporting. It is separate from document retrieval, model processing, and cache checks.
- The extension screens document URLs and text before analysis and escapes summary text before displaying it. These checks help reduce risk from untrusted documents.

## Known Limitations

- Agreement detection depends on how a site implements its buttons and forms. Some actions can proceed without showing the extension.
- Some legal documents are blocked, missing, or unreadable, including scanned PDFs without selectable text. Summaries reflect the sources the extension was able to retrieve and read.
- AI summaries can miss or misread important terms. Use the original documents for exact wording and verify any steps before acting on them.

## Roadmap

- [ ] Generate opt-out resources such as forms and email templates
- [ ] CCPA/GDPR deletion request generation and compliance tracking
- [ ] Publish to the Chrome Web Store

## About

I'm a healthcare professional with over a decade in the field and less than a year of coding experience. I started this project with no JavaScript knowledge, no CS background, and no idea what a service worker was.

What I did have was a reason. I got tired of watching people, including myself, get buried in loan calls and spam because some website buried a data-selling clause in a wall of legal text that nobody reads. That's the problem TOS Guardian exists to solve.

If you're a developer looking at this code and thinking "not bad for a first project", honestly, thank you. If you're a regular person who just wants to know what you're agreeing to, that's who this was built for.

## Contributing

Pull requests welcome. Please open an issue first for anything beyond small fixes.

## License

TOS Guardian is licensed under the [MIT License](LICENSE). The bundled `tldts` library includes its [own license notice](vendor/tldts.LICENSE).
