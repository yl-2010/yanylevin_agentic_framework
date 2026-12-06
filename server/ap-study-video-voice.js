/**
 * AP study morning video voice.
 * Change AP_STUDY_VIDEO_VOICE_ID to swap the speaker. That is the only setting.
 *
 * Kokoro 82M. af_heart is the expressive voice installed on this Mac.
 * server/ap_study_video_speak.py reads this id and uses it on every line.
 * A voice id that starts with "a" uses lang_code "a". One that starts with "b" uses "b".
 * Orpheus is not the video voice. It skipped words and the accent changed between clips.
 *
 * Weights: ~/Library/Application Support/yanylevin/voice-models/kokoro/kokoro-v1_0.pth
 * Voice pack: that folder's voices/<id>.pt
 * Interpreter: ~/Library/Application Support/yanylevin/voice-speech-venv/bin/python
 */
export const AP_STUDY_VIDEO_VOICE_ID = "af_heart";
