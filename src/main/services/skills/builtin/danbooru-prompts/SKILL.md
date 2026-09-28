---
name: danbooru-prompts
title: Danbooru prompt helper
description: Writes and checks prompts for anime image models that read Danbooru tags (Illustrious, NoobAI, Pony, Anima). Use when writing or fixing a prompt for a tag-based model, or when the user asks which tags to use.
version: 1.0.0
author: Stitch
icon: tags
areas: [generate, chat]
formats: [danbooru, pony, anima]
capabilities: ["fetch:danbooru.donmai.us"]
prompts:
  generate: |
    Tag craft: use real Danbooru tags (spaces, not underscores). Count first (1girl, 1boy, 2girls, solo), then for each character hair length and colour, hairstyle, eye colour, clothing item by item with colours, accessories; then expression, pose or action, framing (portrait, upper body, cowboy shot, full body), camera angle, background and setting, lighting and time of day. Prefer specific tags ("white thighhighs") to vague ones, don't repeat an idea with synonyms, never write sentences.
tools:
  - name: tidy_tags
    description: Clean up a Danbooru tag prompt — lowercase, underscores to spaces, duplicates removed, count tags first and the model family's quality tags added.
    script: tools/tidy_tags.js
    parameters:
      type: object
      properties:
        tags: { type: string, description: "Comma-separated tags, or a rough prompt." }
        family: { type: string, enum: [illustrious, pony, anima], description: "Model family; adds its quality tags." }
      required: [tags]
  - name: lookup_tags
    description: Look up real Danbooru tags that match a word, with how many posts use them, to pick tags the model actually knows.
    script: tools/lookup_tags.js
    parameters:
      type: object
      properties:
        query: { type: string, description: "A word or part of a tag, e.g. thighhigh or ponytail." }
        limit: { type: integer, minimum: 1, maximum: 20 }
      required: [query]
---

# Danbooru prompt helper

Anime checkpoints such as Illustrious, NoobAI, Pony and Anima were trained on Danbooru tags, so they follow tag prompts far better than sentences.

## Writing a prompt

1. Start with the count: `1girl`, `1boy`, `2girls`, `solo`, `no humans`.
2. For each character: hair (length, colour, style), eyes, skin, clothing piece by piece with colours, accessories.
3. Expression, pose and action (`smile`, `looking at viewer`, `sitting`, `holding sword`).
4. Framing and camera: `portrait`, `upper body`, `cowboy shot`, `full body`, `from above`, `from below`, `dutch angle`.
5. Setting, lighting and time: `city street`, `night`, `rain`, `backlighting`, `sunset`.

Tags use spaces, not underscores. Keep it under about 60 tags and don't write sentences (Anima also takes one short sentence at the end).

## Tools

- **tidy_tags** — normalises a draft prompt and adds the quality tags for the family (`illustrious`, `pony`, `anima`). Run it on your final prompt.
- **lookup_tags** — asks Danbooru which real tags match a word, most used first. Use it when you are unsure a tag exists (for example the right name for a hairstyle or a garment).

While this skill is on, the tag craft above is also added to every prompt Stitch writes for a tag-based model — story stills, character portraits and chat images.
