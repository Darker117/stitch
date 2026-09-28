---
name: chat-summary
title: Summarise the chat
description: Summarises the current conversation — the goal, what was made (with asset ids), decisions, open questions and next steps. Use when the user asks for a recap or a summary of this chat.
version: 1.0.0
author: Stitch
icon: message
areas: [chat]
capabilities: [llm, "db:read:chats"]
tools:
  - name: summarise_chat
    description: Summarise this chat so far. Reads the conversation and asks the text model for a structured recap.
    script: tools/summarise_chat.js
    parameters:
      type: object
      properties:
        focus: { type: string, description: "Optional: what the summary should focus on." }
        style: { type: string, enum: [bullets, paragraph], description: "bullets (default) or one paragraph." }
---

# Summarise the chat

When the user asks for a recap ("summarise this chat", "where are we?", "what did we make?"), call **summarise_chat** and give them its summary. Keep asset ids and names exactly as they appear; add at most one line of your own, such as a suggested next step.

The tool reads only the chat it is called from (it needs permission to read your chats) and uses the same text model as the chat.
