---
name: chat-widgets
description: Add a map, place cards, images, or an interactive chart to a chat reply. Use for place suggestions and a place's hours too.
---

# Chat widgets

Widgets are cards in a carousel under the text bubble. Write a short intro in markdown, then put the fences at the end of the reply. Express strips them out.

- No HTML in the bubble. It shows as raw text.
- No markdown images (`![alt](url)`). iOS does not render them. Use an image widget.

````
Short intro in the text bubble.

```widget map
{"pins":[{"id":"example-cafe","lat":47.123,"lng":-122.123,"title":"Example Cafe","subtitle":"Italian","description":"Quiet Italian with a serious wine list and a patio that stays calm even on busy nights. A strong sit-down pick when you want a real dinner, not a downtown scene."}]}
```

```widget image
{"url":"https://...","alt":"optional"}
```
````

## Map

One map per reply. Always send the full map, on the web too, so an iPhone can open the same chat. Yan's own location comes from the phone-location skill.

- A pin needs `id`, `lat`, `lng`, `title`, and `description`. `subtitle` is optional: a cuisine, a neighborhood, or hours.
- **Suggested places need at least 5 pins:** restaurants, cafes, nearby, "where should I go", alternatives. If fewer real options fit, say so and pin all of them. One or two pins are right only for a place Yan named or a single known destination.
- Each pin becomes its own location card, so do not make an `html` widget for a place, and do not set card colors.
- `description` is the body of that card: 1 or 2 full sentences on what the place is and why it fits. Never one word, a cuisine, a neighborhood, or a copy of the subtitle.

## Image

One HTTPS photo per card. Add more image widgets for a gallery.

## HTML

`widget html` is only for a custom chart or something interactive that is not a place. When colors matter, send two fences with the same `id=`, one `theme=light` and one `theme=dark`.

## Place hours

Do not trust Apple Maps hours. Before you state hours anywhere in the reply:

1. Fetch the hours page on the place's own website.
2. If it has no site or no hours there, use Google Maps.
3. Open Ardia (personal-browser skill) only when that page needs JavaScript or a login and the fetch came back empty.
4. If you cannot verify the hours, say so.
