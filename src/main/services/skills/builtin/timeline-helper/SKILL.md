---
name: timeline-helper
title: Timeline assistant
description: Reads and edits Studio timelines — lists what is on a timeline and adds text captions or title cards. Use when the user asks about a video edit in the Studio or wants titles or captions on it.
version: 1.0.0
author: Stitch
icon: film
areas: [studio, chat]
capabilities: ["db:read:timelines", "db:write:timelines", "db:read:assets"]
tools:
  - name: describe_timeline
    description: List a Studio timeline's tracks and clips (start, length, source asset or text). Without a name, the most recently edited timeline.
    script: tools/describe_timeline.js
    parameters:
      type: object
      properties:
        timeline: { type: string, description: "Timeline name (optional)." }
  - name: add_caption
    description: Add a text caption or title card to a Studio timeline.
    script: tools/add_caption.js
    parameters:
      type: object
      properties:
        timeline: { type: string, description: "Timeline name (optional: the most recent one)." }
        text: { type: string, description: "The caption text." }
        start: { type: number, description: "Start time in seconds." }
        duration: { type: number, description: "How long it stays, seconds (default 3)." }
        position: { type: string, enum: [top, center, bottom], description: "Where on screen (default bottom)." }
        size: { type: number, description: "Font size in pixels at full resolution (default 84)." }
      required: [text, start]
---

# Timeline assistant

Tools for the Studio's video editor, used from chat.

- **describe_timeline** — what is on a timeline: tracks, clips with their start and length, the asset each clip plays and any text.
- **add_caption** — puts a caption or title card on the timeline's text track (created if missing), with a short fade in and out.

Describe the timeline first when the user refers to "the second shot" or "after the intro", so captions land at the right time. Changes appear in the Studio right away and can be undone there.
