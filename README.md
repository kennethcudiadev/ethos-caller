# Speaking Frog

Speaking Frog is a Windows desktop voice assistant. Double-click `Speaking Frog.exe`. The window opens in Microsoft Edge, listens on the device you choose, and answers with the signed-in ChatGPT account.

## Audio setup for a call

Press **Start listening** to capture the Windows default playback device directly. Set the caller app to play through that device (usually your headphones). Under **Audio**, the default Listen source is **Windows system audio (default output)**.

Set Speaking Frog **Speak** to **CABLE Input** and the caller app microphone to **CABLE Output**. Select your headphones under **Also hear it yourself on** to hear replies locally. **Stop session** releases the capture.

For capture through a virtual audio device instead, use these settings:

| Where | Setting |
| --- | --- |
| Call app speaker (output) | `CABLE Input (VB-Audio Virtual Cable)` |
| Call app microphone (input) | `CABLE Output (VB-Audio Virtual Cable)` |
| Speaking Frog **Listen** | `CABLE Output (VB-Audio Virtual Cable)` |
| Speaking Frog **Speak** | `CABLE Input (VB-Audio Virtual Cable)` |
| Speaking Frog **Also hear it yourself on** | Your headphones or speakers (optional) |

The call hears the bot only when the call app's microphone is `CABLE Output`. A call app left on "Default" uses the Windows default microphone, which is usually your real microphone. Press **Test voice** to play a test sentence through the Speak device.

Device choices, the resume, and the uploaded prompt are saved and come back the next time the app opens.

## Prompt

Speaking Frog loads `default-prompt.txt` from beside the executable when the window opens. Edit the file and reopen Speaking Frog to apply changes. The optional `{{interview_materials}}` marker places the résumé, job description and initial context within the instructions. Without the marker, Speaking Frog appends the materials.

Upload the résumé as `.docx`, `.txt` or `.pdf`. The Interview context view shows how many characters were read. A file that yields almost no text is refused, and a saved résumé like that is flagged when the app opens, because answers cannot talk about your work without it. PDFs from Word, Google Docs and résumé builders use embedded fonts that the built-in PDF reader cannot decode; they are read with pdf.js when `app/vendor/pdfjs/` is present, otherwise upload a `.docx` or `.txt` copy.

Before the call, Speaking Frog has the answer model study the résumé, job description and context once and write a first-person fact sheet (total years of experience worked out against today's date, each role's product, stack and stories, and ready answers to common questions). It starts when ChatGPT is connected, after a résumé upload or job description edit, and on **Start listening**; the Interview context view shows when it is ready. Every answer reads it, so factual questions get a direct answer instead of "let me check my résumé". It is cached until the materials change.

If an answer draft stalls ("let me check my résumé", "I'll get back to you"), it is never spoken and is regenerated. Dropped or slow answers are retried automatically; if ChatGPT still cannot answer, the caller hears a natural request to repeat the question instead of silence.

Under **Interview context → Prompt**, use **View default prompt** to read the file or upload one or more `.txt` or `.md` files as a saved override. **Use default** switches back to the startup prompt.

## Build

```powershell
node desktop/build-exe.js
```

Node.js 22 or newer is required to build. The other computer only needs the exe and Microsoft Edge. Tests run with `node --test tests/`.

The helper stays on `127.0.0.1:8765`. ChatGPT tokens stay in Windows DPAPI storage and are not shown in the window.
