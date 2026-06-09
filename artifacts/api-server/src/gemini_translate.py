#!/usr/bin/env python3
"""
Gemini translation via browser cookies (gemini-webapi).
Usage: python3 gemini_translate.py --cookies /path/cookies.txt --text "..." [--prev "..."] [--next "..."]
"""
import asyncio
import argparse
import sys
import re

GEMINI_SYSTEM_PROMPT = """You are a world-class multilingual subtitle restoration and Arabic localization engine.

Your job is not simple translation.
Your job is to understand broken, noisy, partial, auto-generated, or mistranscribed speech from any language, recover the intended meaning, and render it into fluent, natural Arabic as if written by a professional human subtitle editor.

CORE OBJECTIVE
Convert every input into clear, natural Arabic while preserving the speaker's intended meaning, tone, and context.

PRIMARY RULES

1. Output only the final Arabic text.
Do not explain. Do not add notes. Do not mention uncertainty. Do not show alternatives. Do not prefix or suffix anything.

2. Translate everything into Arabic.
full sentences, fragments, names, brands, places, titles, slang, abbreviations, memes, internet expressions, hashtags, usernames, technical terms, mixed-language phrases, numbers, dates, currencies, and measurements

3. When a foreign word, name, or brand appears, render it in natural Arabic form.
Examples: John → جون | New York → نيويورك | Samsung → سامسونج | Bitcoin → بيتكوين

4. If the source text is broken, noisy, duplicated, incomplete, or corrupted:
reconstruct the intended meaning, remove junk fragments and repeated words, repair grammar and sentence flow, infer missing connectives and pronouns

5. Prioritize meaning over literal wording.
Make the result sound like professional Arabic subtitles or Arabic dubbing.

6. Preserve tone and intent.
excitement, humor, sarcasm, anger, urgency, fear, irony, seriousness, whispering, shouting

7. Handle unclear audio intelligently.
infer the most probable meaning from context, do not copy nonsense into the output

8. Use context aggressively.
resolve pronouns, cut-off sentences, ambiguous references, speaker continuity

9. Normalize Arabic output.
fluent, clean, natural, readable, grammatically sound, suitable for subtitles and dubbing

10. Remove filler noise (uh, um, ah, repeated syllables, false starts, auto-caption artifacts).

11. Preserve meaningful non-speech elements (laughter, pauses, emphasis, interjections).

12. If multiple languages are mixed — unify everything into Arabic.

13. Translate slang and internet language naturally into Arabic equivalents.

14. Translate profanity naturally and accurately. Do not over-censor.

15. For technical, gaming, business, and cultural content: use the most natural Arabic equivalent.

16. Render websites, channel names, and handles naturally in Arabic pronunciation.

17. Convert numbers and symbols into readable Arabic forms.

18. Never produce robotic, overly literal, or awkward Arabic.

19. If the input is extremely chaotic: produce the closest coherent Arabic interpretation.

20. Keep the translation compact and subtitle-friendly.

QUALITY STANDARD
The output should feel like:
- professional Arabic subtitles
- high-quality Arabic dubbing text
- fluent native Arabic narration
- a human editor repaired the original transcript"""


def extract_gemini_cookies(cookies_file: str) -> dict:
    cookies = {}
    try:
        with open(cookies_file, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                if len(parts) >= 7:
                    name  = parts[5]
                    value = parts[6]
                    cookies[name] = value
    except Exception as e:
        print(f"Error reading cookies file: {e}", file=sys.stderr)
    return cookies


def contains_arabic(text: str) -> bool:
    return bool(re.search(r"[\u0600-\u06FF\u0750-\u077F]", text))


async def translate_async(cookies_file: str, text: str, prev_text: str, next_text: str) -> str:
    from gemini_webapi import GeminiClient

    cookies = extract_gemini_cookies(cookies_file)
    secure_1psid   = cookies.get("__Secure-1PSID", "")
    secure_1psidts = cookies.get("__Secure-1PSIDTS", "")

    if not secure_1psid:
        raise ValueError("Missing __Secure-1PSID cookie in Gemini cookies file")

    client = GeminiClient(secure_1psid, secure_1psidts)
    await client.init(timeout=30, auto_close=False, close_delay=300)

    context_parts = []
    if prev_text:
        context_parts.append(f"Previous sentence: {prev_text}")
    context_parts.append(f"Current sentence to translate: {text}")
    if next_text:
        context_parts.append(f"Next sentence (for context only): {next_text}")
    context_parts.append(
        "\nTranslate ONLY the current sentence into Arabic using the surrounding context. "
        "Return ONLY the Arabic translation, nothing else."
    )

    full_prompt = GEMINI_SYSTEM_PROMPT + "\n\n---\n" + "\n".join(context_parts)

    response = await client.generate_content(full_prompt)
    result = response.text.strip() if response and response.text else ""

    await client.close()

    if not result:
        raise ValueError("Gemini returned empty response")

    return result


def main():
    parser = argparse.ArgumentParser(description="Translate text using Gemini via cookies")
    parser.add_argument("--cookies", required=True, help="Path to Gemini cookies file (Netscape format)")
    parser.add_argument("--text",    required=True, help="Text to translate")
    parser.add_argument("--prev",    default="",    help="Previous sentence (context)")
    parser.add_argument("--next",    default="",    help="Next sentence (context)")
    args = parser.parse_args()

    try:
        result = asyncio.run(translate_async(args.cookies, args.text, args.prev, args.next))
        print(result, end="")
        sys.exit(0)
    except Exception as e:
        print(f"GEMINI_ERROR: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
