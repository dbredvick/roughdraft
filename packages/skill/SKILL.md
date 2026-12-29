---
name: plans-and-options-in-roughdraft
description: How this user reviews plans. Use whenever they ask you to plan something, propose an approach or a design, or lay out or compare options, even if they don't name a format or mention Roughdraft. You write the plan as an HTML page, open it with the `roughdraft` command, and revise it from the comments they pin to it. Also use it to get an .html or .md file reviewed, and when they say they're done reviewing one.
metadata:
  source: https://github.com/dbredvick/roughdraft
---

# Plan on a page they can comment on

A plan in chat, or in a long Markdown file, leaves the user describing which part they mean. On a page they can point: they click the row, the option or the sentence they disagree with and say why, and you get that comment with the exact element attached. HTML also lets a plan show things, such as two options side by side, a mock of the screen, or a diagram of who calls what. So when the user asks for a plan, a proposal or a set of options, what you hand back is an HTML file open in Roughdraft, and the chat message just says it's there.

A question with a short answer is still just a question. Answer it in chat.

## A round

**Write one self-contained HTML file.** Run `roughdraft help plan` before your first one. It explains what makes a plan easy to review and prints an example to work from. The part that matters most is a stable `id` on everything worth discussing: sections, options, table rows, list items, figures. Comments hold on to ids, and ids are how the user sees what changed next time. Save the file where the project keeps plans or scratch work, or in a `plans/` folder if it has neither.

**Open it and wait.** `roughdraft open /absolute/path/plan.html` shows the page in the user's browser and exits when they press Send review or Approve. What it prints is their review. They might take a minute or an hour, so the command has to outlive your usual timeout:

- In Claude Code, run it with `run_in_background` and a `timeout` of 7200000. Two hours is the most a background command gets, and the default is ten minutes. Tell the user the plan is open and end your turn. You're woken when it exits, so there's nothing to poll.
- In Codex, the wait is part of the task, and the plan isn't delivered until their review is back. Nothing wakes you after your turn ends, so a turn that ends while they're still reading leaves their comments with nobody. Keep waiting on the same session with empty input until the command exits. Reading a plan properly takes ten to thirty minutes, so expect that many waits in a row. The command says each minute that it's still waiting.
- It starts a local server and opens a browser. If your sandbox blocks that, ask to run it outside the sandbox.

If the wait is cut off, or you've waited an hour and stopped the command, nothing is lost: the page saves their review. `roughdraft watch /absolute/path/plan.html` picks it up again, and returns straight away if they finished in the meantime. Run that too when the user tells you they're done reviewing.

**Answer every comment, then open it again.** Revise the same file and keep the ids of the parts you rewrite. Reply to each comment with what you changed or why you'd leave it, and resolve the ones you've dealt with:

```bash
roughdraft reply /absolute/path/plan.html c1 "Split the migration into its own step." --by Claude
roughdraft resolve /absolute/path/plan.html c1 --summary "Migration is now step 2" --by Claude
```

Use your own name for `--by`. Then `roughdraft open` the same path and wait as before. That is the next round: the page tells them which comments you answered and which parts of the plan changed, and a comment without a reply looks ignored.

**A review that comes back with no open comments means they agree with the plan.** Carry on with whatever they asked for beyond it. If the plan was the whole request, say it's approved and stop.

## When Markdown is the better page

HTML is for showing how something would work. When the thing under review is the wording itself, such as a post, an email or a README, use a `.md` file: there the user can edit your sentences directly and suggest changes. Do the same when they ask for Markdown or the plan already lives in one. `roughdraft open`, the waiting and the printed review work the same way. Read the file when the command exits as well: the comments and suggested changes are in it as CriticMarkup, and anything the user edited directly is only there. `roughdraft help criticmarkup` explains the markup. A comment on the document as a whole has no mark in the text: look for it in the YAML at the end. A comment on code sits just below its code block and quotes the code it's about.

Answer with the same two commands, given the `.md` path: `roughdraft reply /absolute/path/post.md c1 "..." --by Claude`, then `roughdraft resolve` with the same id. They find the right place in the file for you, so there's no markup to edit by hand. Reply before you resolve, because a resolved thread takes no replies.
