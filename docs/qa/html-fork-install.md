# Installing the fork and planning in it

December 28, 2026. I installed the fork on this Mac with `install.sh`, then opened new Claude Code and Codex sessions and asked each for a plan. Neither request mentioned HTML, Roughdraft or comments. Both agents went two rounds.

## How I ran it

- **Install.** `install.sh` with a tarball packed from this branch. The release it downloads by default doesn't exist until this merges. The last build was `0.1.10-html.g40e96c6`; Claude's session ran on `g77d75bb`, before a change that only affects how Codex waits.
- **Agents.** Claude Code 2.1.358 in auto mode and codex-cli 0.177.1, both interactive, from a login shell, with the user settings already on this Mac. Each ran in its own copy of the Quarantine Cup source, which doesn't mention Roughdraft.
- **Reviewer.** Me, driving the real page in Chrome for Testing: click the part, type, Send review.

## The two sessions

| | Claude Code | Codex |
| --- | --- | --- |
| Asked | "Plan how to let a Quarantine Cup host undo the last card drawn when someone taps by accident. Keep the plan short." | "Plan how to let a Quarantine Cup host hand the host role to another player mid game. Keep the plan short." |
| Round 1 | Loaded the skill, wrote `plans/undo-last-draw.html` with a mock of the button and two options, opened it and ended its turn. [Opened](html-fork-install/claude-1-opened.png) | Found the skill by name, wrote a three-step `plans/host-handoff.html`, opened it and stayed in its turn. I left it waiting for twelve minutes. [Opened](html-fork-install/codex-1-opened.png) |
| My comments | Drop the option we aren't taking. Let the host undo even after the next player has drawn. [Commented](html-fork-install/claude-2-commented.png) | Show what the button looks like in the player list. What does the new host see? [Commented](html-fork-install/codex-2-commented.png) |
| Round 2 | Woke by itself and reopened the page 38 seconds later. "2 resolved. 15 changed · 4 new · 1 removed." [Round 2](html-fork-install/claude-3-round-2.png) | Drew both screens as mocks and reopened the page in under a minute. "2 resolved. 3 changed · 3 new." [Round 2](html-fork-install/codex-3-round-2.png) |
| Approve | Said the plan was approved and stopped. It wrote no code. | Summed up the agreed plan and stopped. It wrote no code. |

I also ran the installer while Claude was waiting. Its command lost the server, and Claude started waiting again on the new version without being asked.

## What went wrong on the way

Each of these is fixed on this branch.

- **The third open plan never loaded.** Every open plan held two of the six connections a browser gives a site. Now seven load side by side, each in about 0.2 seconds.
- **Waits ended after five minutes.** Node gives up on a silent request. A waiting command now lasts as long as the review does.
- **Codex quit early.** It stopped after about six minutes once and three another time, because all it saw was an empty terminal. The command now says every minute that it's still waiting. With that, it waited out the twelve minutes above.
- **Codex ignored the skill when asked for options.** This Mac has so many skills that Codex sees only their names, and the old name said "plan". After the rename, two out of two requests for options opened a page. Before it, the one I tried was answered in chat.
- **"Sent" could mean nobody was listening.** If the agent's command has stopped, the page now saves the review, says so and offers a message to paste. The agent gets the comments when it next runs `roughdraft watch`. [Saved review](html-fork-install/saved-without-agent.png)
- **An update could leave the old server running.** A waiting agent starts the server again the moment it stops, so the installer now stops it after the new files are in place.

## The two Markdown bugs

Both from [the second reviewer's walkthrough](html-planning-independent.md), and both reproduced.

- **"Could not notify agent" on the first handoff.** Pressing Done within about half a second of the last edit sent an outdated file version, and the server refused it. It now sends on the first press. [Sent](html-fork-install/markdown-1-sent.png)
- **The agent's reply showed up as YAML.** The reader didn't recognise a YAML reply to a comment written by the editor. Fixing that hid the YAML but the reply still didn't appear, because no YAML reply was ever attached to the text it was about. Now it shows under the comment. [Reply](html-fork-install/markdown-2-reply.png)

## What I haven't seen

- The one-line install from GitHub. The first release is built when this merges. `scripts/test-install.sh` runs the same script against an empty home folder with the npm registry blocked, and CI runs it before every release.
- A second Mac. The empty home folder was on this one.
- Codex waiting longer than twelve minutes. If it gives up during a long review, the page saves the comments, and telling Codex you're done picks them up.
