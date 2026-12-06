/**
 * AP study morning video voice.
 * Change AP_STUDY_VIDEO_VOICE_ID to swap the speaker.
 *
 * Kokoro 82M, British male Daniel. Orpheus Dan skipped words and changed
 * accent from clip to clip, so it is not the video voice.
 *
 * Weights: ~/Library/Application Support/yanylevin/voice-models/kokoro/kokoro-v1_0.pth
 * Voice pack: that folder's voices/bm_daniel.pt
 * Interpreter: ~/Library/Application Support/yanylevin/voice-speech-venv/bin/python
 * lang_code "b". pipeline(text, voice=AP_STUDY_VIDEO_VOICE_ID). Same id on every line.
 */
export const AP_STUDY_VIDEO_VOICE_ID = "bm_daniel";
