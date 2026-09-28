---
name: backstory-writer
title: Character backstory writer
description: Writes rich, usable backstories for characters — origin, wound, want versus need, secrets, relationships and voice. Use when the user wants a backstory, history or motivation for a character.
version: 1.0.0
author: Stitch
icon: feather
areas: [chat, characters, composer]
capabilities: [llm, "db:read:characters", "db:write:characters"]
prompts:
  characters: |
    Character rubric — make every character specific and playable: a concrete origin (place, class, family) that shaped how they look and talk; one formative wound or turning point and the lie they believe because of it; a want they chase that conflicts with what they actually need; a secret, a contradiction and a habit that shows under stress; visual hooks that follow from their history (scars, worn gear, a keepsake).
  composer: |
    For character cards: give each character a want, a fear or wound, a secret the narrator can reveal later, one relationship to another card and a distinctive way of speaking. Keep entries dense and concrete.
tools:
  - name: write_backstory
    description: Write a backstory for one of the user's saved characters using the rubric. Can also save it as the character's description, but only when the user asked for that.
    script: tools/write_backstory.js
    parameters:
      type: object
      properties:
        character: { type: string, description: "Name of a saved character." }
        focus: { type: string, description: "Optional angle or facts to include, e.g. tragic, noir, raised by smugglers." }
        save: { type: boolean, description: "Save it as the character's description (only if the user asked)." }
      required: [character]
---

# Character backstory writer

A good backstory is something the story can *use*: every line should explain how the character looks, talks or decides.

## The rubric

- **Origin** — a concrete place, class and family that shaped their look and speech.
- **Wound** — one formative event, and the lie they believe because of it.
- **Want vs need** — what they chase, and what would actually help them. The gap is where drama comes from.
- **Secret, contradiction, habit** — something to reveal later, something that doesn't fit, something they do under stress.
- **Visual hooks** — scars, worn gear, a keepsake: details an image model can draw.

## In chat

Call **write_backstory** with the character's name (and a focus if the user gave one). Show the result; only pass `save: true` when the user asked to store it on the character.

This rubric is also given to Character Studio when it invents a character from an idea, and to the Scenario Composer when it writes character cards.
