// Holiday. The site color is a saturated deep blue. Light mode is sapphire
// so captions and links stay readable on white. Dark mode is a brighter blue
// in the same family so it still shows on a dark page. Chat, the send tint,
// and the beam are gold. JYPE stays red. Debate stays slate. Their selected
// chips follow the blue. Debate chat uses the gold.

export default {
  personal: {
    accent: { light: "#0f52ba", dark: "#4a90ea" },
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
    ios: { liveActivity: { light: "#1a457f", dark: "#7aadee" } },
  },
  agent: {
    accent: { light: "#9a7414", dark: "#e2bc5a" },
    pulse: { light: "#f0d9a0", dark: "#f6ebc4" },
    ios: { liveActivity: { hsb: [43, 0.5, 0.86] } },
  },
  jype: {
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
  },
  debate: {
    chipTint: { light: "#0f52ba", dark: "#4a90ea" },
  },
};
