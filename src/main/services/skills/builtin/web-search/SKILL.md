---
name: web-search
title: Web search
description: Search the web and read pages through the private SearXNG that ships with Stitch. Use for facts you aren't sure of, anything recent, real people, places and products, references and visual inspiration.
version: 1.0.0
author: Stitch
icon: globe
areas: [chat, composer]
capabilities: [web]
---

# Web search

While this skill is on, every text model — cloud, local or the one on your phone — gets two tools:

- **web_search** — private metasearch through SearXNG on your own devices (no account, no API key, no tracking). Returns titles, URLs and snippets.
- **open_page** — reads a result as plain text.

The chat assistant searches, opens the one or two most relevant results, then answers and cites the pages as links. It doesn't search for purely creative requests. The Scenario Composer uses the same search to look up real places, periods and facts for a scenario.

Other skills can use the web too: a tool with the `web` permission calls `stitch.web.search(query)` and `stitch.web.open(url)`.
