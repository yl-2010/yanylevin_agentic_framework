---
description: Personal behavior rules stay out of the public framework repo
alwaysApply: true
---

# Personal rules are not mirrored

The public repo is a generated copy. Friend, family, school, and house rules do not belong in it.

A rule is personal when it names a person, a nickname, a room, a class, a chat, or who may do something another person may not. Examples: caps per friend, a sibling's Home exception, a banned group chat, a parent never becomes a todo, a rank order, a school roster.

## Where it goes

Put that rule in a file listed in `scripts/oss-private-paths.mjs`, or inside `oss-skip-start` / `oss-skip-end` in a file that does ship.

When you add a new private-only module, add its path to `scripts/oss-private-paths.mjs` in the same change.

Do not rename the people and let the rule through. A placeholder name on a real person's rule is a leak. Omitting it is the point. A public stub may exist so imports still resolve. The stub has no names and no policy.

## Files that do ship

`guest-agent.js`, `imessage-mention.js`, `personal-agent.js`, and `trackpad-speak.js` are the framework. Named allowlists inside them stay between the skip markers, with a generic fallback after the marker so the public file still parses.

Do not add a new friend exception as a bare string in a skill, a test, a prompt, or a commit subject. Tests that assert a real name stay next to the private module and get listed in `oss-private-paths.mjs`.

`scripts/oss-lib.mjs` is the needle list. The other `scripts/oss-*` files read the real names and values. Never copy any of them to the public repo.
