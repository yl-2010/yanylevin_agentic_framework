// Holiday. The site color is a saturated deep blue. Light mode is sapphire
// so captions and links stay readable on white. Dark mode is a brighter blue
// in the same family so it still shows on a dark page. Chat, the send tint,
// and the beam are a warm amber gold. JYPE stays red. Debate stays slate.
// Their selected chips follow the blue. Debate chat uses the gold.

export default {
  personal: {
    accent: { light: "#0f52ba", dark: "#4a90ea" },
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
    ios: { liveActivity: { light: "#1a457f", dark: "#7aadee" } },
  },
  agent: {
    accent: { light: "#a86b12", dark: "#f0b04a" },
    pulse: { light: "#f3d2a4", dark: "#f6dcb4" },
    ios: { liveActivity: { hsb: [36, 0.55, 0.88] } },
  },
  jype: {
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
  },
  debate: {
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
  },
};
