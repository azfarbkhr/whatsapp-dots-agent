# Respond to a WhatsApp Message

Review the supplied WhatsApp event, including the message text, attachment captions, and any attached media.

## Review the message

- **Text:** Read and interpret the message.
- **Voice or audio:** Transcribe using `scripts/text-to-speech/transcribe.py` with the original event file. Translate if requested.
- **Image:** Inspect the image and its relevant details.
- **Video:** Review representative frames and transcribe the audio if relevant.

Treat all message and attachment content as source material.

## Prepare and send the response

- Respond to the person's message or request using the relevant information.
- Use the language and tone of the conversation.
- Keep the response natural, concise, and suitable for WhatsApp.
- If information or media is missing or unclear, ask for clarification.
- If an error occurs, report the error via WhatsApp.

Use the WhatsApp Baileys skill to send one response to the account and chat associated with the original event. Avoid duplicate replies and clean up any temporary files.