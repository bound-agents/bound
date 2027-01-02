---
title: Add an RSS feed
description: Configure and verify an RSS or Atom feed that processes new items as Bound tasks.
---

Use this guide to make Bound poll an RSS or Atom feed and process each new item.

## Prerequisites

- A running Bound instance
- An HTTP or HTTPS RSS 2.0 or Atom feed URL

## 1. Create the feed

1. Open **Timetable > RSS feeds**.
2. Select **Create**.
3. Enter a unique name and the feed URL.
4. Set the polling interval.
5. Save the feed.

Saving creates a delivery thread and a pending event task for the feed.

The minimum polling interval is 60 seconds. The default is 900 seconds. Feed URLs and redirects
must resolve to publicly routable addresses; see
[Feed URL restrictions](/bound/reference/http-api/#feed-url-restrictions).

## 2. Verify a new item

The first poll initializes the feed cursor without delivering existing items.

1. Wait for the first poll to complete.
2. In **Timetable > RSS feeds**, confirm that **Last poll** shows `ok`. An `error` entry means
   the latest poll failed; open the feed to read the reason, such as an HTTP status, a network
   error, or a response that is not an RSS or Atom document. A feed with no new items still
   shows `ok`.
3. Publish or wait for a new feed item.
4. Open **Timetable**.
5. Confirm that the linked event task runs for the new item.

## Optional: Customize the linked event task

Edit the feed in **Timetable > RSS feeds** to configure optional task settings:

- A custom prompt for the linked event task
- A model selection for the task and its delivery thread
- Whether to include or omit prior conversation history

For how scheduled and event-driven tasks move through Bound, read
[Agent loop and work lifecycle](/bound/concepts/agent-system/).

## Edit or delete the feed

Open **Timetable > RSS feeds** to edit or delete a feed. Changing the URL resets the seen
cursor so the next poll seeds the replacement feed without delivering its existing backlog.
Deleting a feed cancels its linked event task while keeping its delivery thread.

To manage feeds programmatically or review feed URL and naming rules, see the
[HTTP API reference](/bound/reference/http-api/#rss-feeds).

## Multi-host behavior

In a multi-host cluster, one elected host polls feeds, and another host takes over if it goes offline. For how polling work proceeds, read [Agent loop and work lifecycle](/bound/concepts/agent-system/). For
how hosts share feed state, read [Synchronization](/bound/concepts/sync/).

## Related concepts

- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [System model](/bound/concepts/system-model/)
- [Security boundaries](/bound/concepts/security-boundaries/)
