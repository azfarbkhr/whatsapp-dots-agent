# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["faster-whisper==1.2.1", "av==16.0.1"]
# ///

import argparse
from contextlib import closing
from http.client import HTTPConnection
import json
from pathlib import Path
from shutil import copyfileobj
import sys
from tempfile import TemporaryFile
from urllib.parse import urlencode


def voice_attachment(event_file):
    event = json.loads(event_file.read_text(encoding="utf-8-sig"))
    message = event.get("data", {}).get("message") or {}
    for attachment in message.get("attachments") or []:
        if attachment.get("type") in {"voice", "audio"} and attachment.get("ref"):
            return attachment["ref"]
    raise ValueError("The event has no WhatsApp voice or audio attachment reference.")


def fetch_audio(ref, audio):
    # Use the local cache endpoint, even when the event contains a media URL.
    with closing(HTTPConnection("127.0.0.1", 3211, timeout=15)) as connection:
        connection.request("GET", "/api/dashboard/media?" + urlencode({"ref": ref}))
        with connection.getresponse() as response:
            if response.status == 404:
                raise ValueError("The recording is not cached. Download it in WhatsApp Dots Agent Chats.")
            if response.status != 200:
                raise ValueError(f"The local media endpoint returned HTTP {response.status}.")
            copyfileobj(response, audio)
    audio.seek(0)


def main():
    parser = argparse.ArgumentParser(description="Transcribe WhatsApp or local audio with Whisper.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--event-file", type=Path, help="WhatsApp event containing a voice or audio attachment")
    source.add_argument("--audio-file", type=Path, help="Local audio file, such as a track extracted from a video")
    parser.add_argument("--model", default="small", help="faster-whisper model name or local directory")
    parser.add_argument("--translate-to-english", action="store_true")
    args = parser.parse_args()

    try:
        audio_source = args.audio_file.open("rb") if args.audio_file else TemporaryFile(mode="w+b")
        with audio_source as audio:
            if args.event_file:
                fetch_audio(voice_attachment(args.event_file), audio)
            from faster_whisper import WhisperModel

            model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=4)
            task = "translate" if args.translate_to_english else "transcribe"
            segments, _ = model.transcribe(audio, task=task, vad_filter=True)
            transcript = " ".join(segment.text.strip() for segment in segments if segment.text.strip())
        if not transcript:
            raise ValueError("Whisper found no intelligible speech.")
    except Exception as error:
        print(f"Voice transcription failed: {error}", file=sys.stderr)
        return 1

    sys.stdout.reconfigure(encoding="utf-8")
    print(transcript)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
