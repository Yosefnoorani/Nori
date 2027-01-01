# I manage developers. Soon I'll be managing what their agents are allowed to do.

*A different starting point for reviewing AI-written code: approve the permissions, and let the compiler enforce them.*

AI agents make it easy to produce more code than a team can carefully read. As a development manager, I don't think the answer is to ask everyone to read faster. We need a better thing to put in front of the person who signs off.

That's why I'm building [Verlo](https://github.com/Yosefnoorani/Verlo), an open-source, general-purpose programming language. The agent handles the implementation, with security checks built into the language. The developer approves a summary of what the program is allowed to do instead of reading the code line by line.

## Start with a customer invoice

Take the [SaaS invoice example](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api) in the Verlo repository. It's a backend shared by many customers. Each customer has projects and invoices, and users can ask an AI model to summarize an invoice.

I can run `verlo review` and see, in plain terms:

- The program reads and writes the projects and invoices tables, and that access is scoped to the current customer.
- It exposes routes to list projects, create an invoice, and summarize an invoice.
- It doesn't call any external hosts.
- A model call is limited to $0.02, with a three-second timeout.

This summary comes from the compiler. I wouldn't accept an agent's own account of what it changed as the basis for an approval. The agent may leave something out, and a short, confident description can still be wrong.

## Approval should survive the next change

Once a person is satisfied, `verlo review --approve` records the summary in a file called `verlo.approved`. Think of it as a lockfile for permissions. A later change that reduces access can pass. A change that expands it fails to compile until someone approves the expansion.

The example includes such a change. A route that used to list projects, `GET /projects`, is redirected to the AI summary handler, and the model budget goes up. Here's an excerpt from the compiler's response:

```text
error[E900_EXCEEDS_APPROVED_VIEW]
  + max AI cost in 'summarize_invoice' rose from $0.02 to $0.1
  + route GET /projects handler changed from 'list_projects_handler' to 'summarize_invoice'
  + route GET /projects gained effect 'net'
```

That's a conversation a tech lead and a manager can have without tracing the whole program. Did we intend to add a paid model call to this endpoint? If yes, approve it. If no, send it back.

## Don't ask people to approve obvious security bugs

Some code shouldn't reach a reviewer as an approval request at all. In the same invoice example, removing the customer filter from the invoice query makes compilation fail immediately. The compiler also refuses to compile secrets written to logs, functions accessing tables they weren't given, and model calls with no budget. Those errors go back to the agent with a hint about how to fix them, so the language takes repetitive security work off both the agent and the reviewer.

## Who holds the pen

There's an obvious loophole. If the agent can run the approval command itself, it can grant itself more permissions. The compiler has no way to know who ran that command. The team has to protect the approval file in version control, using CODEOWNERS and branch protection so that changes require a human review. I'd also keep direct write access to the main branch away from coding agents.

## Others are working on this too

Anthropic's [Rattle](https://github.com/anthropics/rattle) starts from a similar premise. People review formal specifications, and agents produce the code along with proofs. Those proofs give much deeper guarantees than Verlo's, but reading formal contracts is a skill of its own. [Jacquard](https://research.friendmachine.co/jacquard/), from FriendMachine, also tracks the effects of model-written code and compares them with a manifest.

I built Verlo for the review habits of a typical product team. The reviewer gets a readable view that the compiler generates. The decision is saved in a lockfile. The build fails if a new version goes beyond it. That's a narrower promise, and it's one I'd expect any developer on a team to understand.

## Where Verlo stands

This is an early prototype, v0.1, and I wouldn't put it in production yet. It doesn't tell you whether the business logic is correct, and it hasn't been independently audited. It runs on a TypeScript runtime today, with WebAssembly for numeric code only. A full WebAssembly backend and native compilation are on the roadmap.

I also don't know yet how much time this saves compared with a normal review. I'd rather learn that from other teams than claim a number now.

You can read the code and run the invoice example from the [Verlo repository on GitHub](https://github.com/Yosefnoorani/Verlo) (MIT license), or open the [browser playground](https://yosefnoorani.github.io/Verlo/).

If your team received a change like the one above, would this summary be enough for you to approve it? What's missing?
