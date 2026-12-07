// Holiday. The site color is navy. Light mode is a gray-blue so captions and
// links stay readable on white. Dark mode is a lighter steel blue so that
// navy still shows on a dark page. Chat, the send tint, and the beam are
// gold. JYPE stays red. Debate stays slate. Their selected chips follow the
// navy. Debate chat uses the gold.

export default {
  personal: {
    accent: { light: "#5a7692", dark: "#a7c3d9" },
    chipTint: { light: "#5a7692", dark: "#a7c3d9" },
    ios: { liveActivity: { light: "#4c6278", dark: "#b7cde0" } },
  },
  agent: {
    accent: { light: "#9a7414", dark: "#e2bc5a" },
    pulse: { light: "#f0d9a0", dark: "#f6ebc4" },
    ios: { liveActivity: { hsb: [43, 0.5, 0.86] } },
  },
  jype: {
    chipTint: { light: "#5a7692", dark: "#a7c3d9" },
  },
  debate: {
    chipTint: { light: "#5a7692", dark: "#a7c3d9" },
  },
};
