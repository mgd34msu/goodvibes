// GENERATED FILE: DO NOT EDIT BY HAND.
// Regenerate with `bun run release:prepare` (scripts/generate-command-actions.ts),
// from the engine's contracts/artifacts/command-actions.json.
import type { CommandActionsSnapshot } from '../command-actions-types';

export const COMMAND_ACTIONS: CommandActionsSnapshot = {
  "commands": [
    {
      "name": "agents",
      "title": "Your agents",
      "summary": "What your agents are doing: open them in the Work place, start agents, host a coding agent, hand work on, and stop work",
      "group": "Agents and work",
      "actions": [
        {
          "id": "hostable",
          "capability": {
            "id": "agents.hostable",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See coding agents you can host",
          "word": "hostable",
          "line": "/agents hostable",
          "sentence": "Lists the third-party coding agents found on this machine (Claude Code, Codex, opencode) that can be hosted.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"agents.hostable\""
            }
          },
          "inputs": []
        },
        {
          "id": "host",
          "capability": {
            "id": "agents.host",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Host a coding agent",
          "word": "host",
          "line": "/agents host <coding agent> [<folder>]",
          "sentence": "{agent} starts as a long-running session in the folder given; it is listed in the Sessions place as a shared session, where you send it work and close it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "loosens-a-protection",
          "riskWords": "loosens a protection",
          "ownerOnly": {
            "reason": "hosting a coding agent starts an external agent outside GoodVibes' permission gate",
            "instead": "Ask the owner to host it in Work and agents, Coding agents."
          },
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"agents.host\"",
              "inputs.agent": "agent",
              "inputs.directory": "directory"
            }
          },
          "inputs": [
            {
              "id": "agent",
              "label": "Coding agent",
              "help": "The coding agents found on this machine",
              "kind": "choice",
              "choices": {
                "list": "agents.hostable"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "directory",
              "label": "Folder",
              "help": "Where it works",
              "kind": "path",
              "freeTextReason": "a folder on this machine",
              "required": {
                "default": "",
                "defaultMeans": "the current folder"
              },
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "team",
          "capability": {
            "id": "agents.team",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See team modes and recipes",
          "word": "team",
          "line": "/agents team",
          "sentence": "Shows the team modes and recipes you can start agents from, with the tasks running now.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": []
        },
        {
          "id": "start",
          "capability": {
            "id": "agents.start",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Start an agent in a team mode",
          "word": "start",
          "line": "/agents start <kind of agent> <what to do...>",
          "sentence": "An agent ({mode}) starts on \"{title}\"; Your agents shows its progress and its record, for this session only.",
          "done": "",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "mode",
              "label": "Kind of agent",
              "help": "What it does",
              "kind": "choice",
              "choices": [
                {
                  "value": "local-engineer",
                  "label": "An engineer here",
                  "help": "Gathers, plans, then changes files in this project."
                },
                {
                  "value": "local-shell",
                  "label": "A shell task here",
                  "help": "Runs commands directly."
                },
                {
                  "value": "remote-engineer",
                  "label": "An engineer on a remote runner",
                  "help": "Started from the Runners tab of the Work place; listed here for the recipes that use it."
                },
                {
                  "value": "teammate",
                  "label": "A general teammate",
                  "help": "A focused helper in this session."
                },
                {
                  "value": "research",
                  "label": "A researcher",
                  "help": "Reads and reports; changes nothing."
                },
                {
                  "value": "dream",
                  "label": "A speculative researcher",
                  "help": "Explores an idea freely, then reports."
                },
                {
                  "value": "review",
                  "label": "A reviewer",
                  "help": "Reviews work; changes nothing."
                },
                {
                  "value": "verifier",
                  "label": "A verifier",
                  "help": "Checks that work meets what was asked."
                },
                {
                  "value": "integration",
                  "label": "An integrator",
                  "help": "Brings finished work together."
                }
              ],
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "title",
              "label": "What to do",
              "help": "The task, the way you would ask in the chat",
              "kind": "long-text",
              "freeTextReason": "your own words for the task",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "recipe",
          "capability": {
            "id": "agents.recipe",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Run a recipe of agents",
          "word": "recipe",
          "line": "/agents recipe <recipe> <what to do...>",
          "sentence": "The {recipe} recipe runs on \"{title}\": each step starts when the one before it finished, and a step that fails stops the rest.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "recipe",
              "label": "Recipe",
              "help": "Agents that run one after another, each handed the last one's report",
              "kind": "choice",
              "choices": [
                {
                  "value": "research-implement-review",
                  "label": "Research, build, review, verify",
                  "help": "Research first, build second, then review and verify."
                },
                {
                  "value": "remote-certification",
                  "label": "Build remotely, review and integrate here",
                  "help": "A remote engineer builds; it is reviewed and integrated here."
                },
                {
                  "value": "triage-delegate-integrate",
                  "label": "Triage, hand to a teammate, integrate",
                  "help": "Triage here, give focused work to a teammate, then integrate."
                },
                {
                  "value": "dream-then-certify",
                  "label": "Explore, then build, review and verify",
                  "help": "A speculative pass, grounded by building, review and verification."
                }
              ],
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "title",
              "label": "What to do",
              "help": "The task, the way you would ask in the chat",
              "kind": "long-text",
              "freeTextReason": "your own words for the task",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "archetypes",
          "capability": {
            "id": "agents.archetypes",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See agent archetypes",
          "word": "archetypes",
          "line": "/agents archetypes",
          "sentence": "Lists the built-in and project agent archetypes, their family, and any that have problems to fix.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": []
        },
        {
          "id": "archetype",
          "capability": {
            "id": "agents.archetype",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See one archetype",
          "word": "archetype",
          "line": "/agents archetype <archetype>",
          "sentence": "Shows archetype {archetype}: its family, how it works, its tools, where it is defined and its problems.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "archetype",
              "label": "Archetype",
              "help": "Built-in and project archetypes",
              "kind": "choice",
              "choices": {
                "list": "agents.archetypes"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "start-archetype",
          "capability": {
            "id": "agents.start-archetype",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Start an agent from an archetype",
          "word": "start-archetype",
          "line": "/agents start-archetype <archetype> <what to do...>",
          "sentence": "An agent from archetype {archetype} starts on \"{title}\" in this session; Your agents shows its progress.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "archetype",
              "label": "Archetype",
              "help": "Built-in and project archetypes",
              "kind": "choice",
              "choices": {
                "list": "agents.archetypes"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "title",
              "label": "What to do",
              "help": "The task, the way you would ask in the chat",
              "kind": "long-text",
              "freeTextReason": "your own words for the task",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "hand-off",
          "capability": {
            "id": "agents.hand-off",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Hand over coding work to the terminal app",
          "word": "hand-off",
          "line": "/agents hand-off [--review] [--reason <why>] [--success <done when>] [--workspace <where>] [--priority <priority>] <the work...>",
          "sentence": "\"{task}\" goes to the terminal app as a new shared session on the daemon, which asks before it changes anything; the hand-off is kept in Handed off.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"agents.hand-off\"",
              "inputs.task": "task",
              "inputs.review": "review",
              "inputs.reason": "reason",
              "inputs.success": "success",
              "inputs.workspace": "workspace",
              "inputs.priority": "priority"
            }
          },
          "inputs": [
            {
              "id": "task",
              "label": "The work",
              "help": "What to build, fix or review, in full",
              "kind": "long-text",
              "freeTextReason": "your own words for the work",
              "required": true,
              "typed": {
                "tail": true
              }
            },
            {
              "id": "review",
              "label": "Reviewed",
              "help": "Whether the terminal app has its work reviewed",
              "kind": "choice",
              "choices": [
                {
                  "value": "no",
                  "label": "No review asked"
                },
                {
                  "value": "yes",
                  "label": "Review the work too"
                }
              ],
              "required": {
                "default": "no",
                "defaultMeans": "no review asked"
              },
              "typed": {
                "flag": "--review",
                "switchOn": "yes"
              }
            },
            {
              "id": "reason",
              "label": "Why",
              "help": "Why it goes to the terminal app",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "not given"
              },
              "typed": {
                "flag": "--reason"
              }
            },
            {
              "id": "success",
              "label": "Done when",
              "help": "What shows the work is right",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "not given"
              },
              "typed": {
                "flag": "--success"
              }
            },
            {
              "id": "workspace",
              "label": "Where",
              "help": "A project, folder or worktree to work in",
              "kind": "text",
              "freeTextReason": "a name or path",
              "required": {
                "default": "",
                "defaultMeans": "not given"
              },
              "typed": {
                "flag": "--workspace"
              }
            },
            {
              "id": "priority",
              "label": "Priority",
              "help": "How soon, or a deadline",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "not given"
              },
              "typed": {
                "flag": "--priority"
              }
            }
          ]
        },
        {
          "id": "handed-off",
          "capability": {
            "id": "agents.handed-off",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See work you handed off",
          "word": "handed-off",
          "line": "/agents handed-off [<hand-off>]",
          "sentence": "Shows the work you handed off {session}, with its session, whether it was taken, and its latest answer.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"agents.handed-off\"",
              "inputs.session": "session"
            }
          },
          "inputs": [
            {
              "id": "session",
              "label": "Hand-off",
              "help": "Work you handed to the terminal app, newest first",
              "kind": "choice",
              "choices": {
                "list": "agents.handed-off",
                "allowOther": {
                  "reason": "a session id"
                }
              },
              "required": {
                "default": "",
                "defaultMeans": "all of them"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "stop",
          "capability": {
            "id": "agents.stop",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Stop one of the agents you started",
          "word": "stop",
          "line": "/agents stop <agent> [--note <why>]",
          "sentence": "Agent {agent} is stopped; what it has not finished is not done.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "agent",
              "label": "Agent",
              "help": "Agents running now",
              "kind": "choice",
              "choices": {
                "list": "agents.running",
                "allowOther": {
                  "reason": "an agent id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "note",
              "label": "Why",
              "help": "A note kept with the stop",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no note"
              },
              "typed": {
                "flag": "--note"
              }
            }
          ]
        },
        {
          "id": "stop-group",
          "capability": {
            "id": "agents.stop-group",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Stop a group of agents",
          "word": "stop-group",
          "line": "/agents stop-group <group>",
          "sentence": "Every agent still running in the group {group} is stopped.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "group",
              "label": "Group",
              "help": "Groups with agents running",
              "kind": "choice",
              "choices": {
                "list": "agents.groups",
                "allowOther": {
                  "reason": "a group id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "stop-branch",
          "capability": {
            "id": "agents.stop-branch",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Stop an agent and every agent it spawned",
          "word": "stop-branch",
          "line": "/agents stop-branch <agent>",
          "sentence": "Agent {agent} and every agent it spawned, and they spawned, are stopped.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It runs in the terminal app's session."
          },
          "inputs": [
            {
              "id": "agent",
              "label": "Agent",
              "help": "Agents running now",
              "kind": "choice",
              "choices": {
                "list": "agents.running",
                "allowOther": {
                  "reason": "an agent id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "bug",
      "title": "Create diagnostic bug bundle",
      "summary": "Package a secret-scrubbed diagnostic zip archive for bug reports.",
      "group": "System",
      "report": "bug.bundle",
      "actions": [
        {
          "id": "bug.bundle",
          "label": "Package a diagnostic bug bundle",
          "word": "bundle",
          "line": "/bug bundle [<bug description...>]",
          "sentence": "Create a secret-scrubbed diagnostic bug bundle.",
          "done": "Created a secret-scrubbed diagnostic bug bundle.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "Diagnostic bug bundles capture the active terminal session."
          },
          "inputs": [
            {
              "id": "note",
              "label": "Bug description",
              "help": "Optional short description of the problem to include in the diagnostic bundle.",
              "kind": "text",
              "freeTextReason": "A bug note is written in the person's own words.",
              "required": {
                "default": "",
                "defaultMeans": "include no extra description note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        }
      ]
    },
    {
      "name": "changes",
      "title": "Code and changes",
      "summary": "Opens Code and changes: changed files, git, worktrees and code lookups",
      "group": "Conversation",
      "actions": []
    },
    {
      "name": "checkpoint",
      "title": "Checkpoints",
      "summary": "Snapshots of the workspace's files: see them, make one, put the files back, or go back to an earlier turn",
      "group": "Conversation",
      "report": "list",
      "actions": [
        {
          "id": "list",
          "capability": {
            "id": "checkpoint.list",
            "group": "conversation",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See your checkpoints",
          "word": "list",
          "line": "/checkpoint list",
          "sentence": "Lists the workspace checkpoints (snapshots of your files), newest first, with how old each is and how much it added.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Checkpoints of this workspace are kept by the terminal app."
          },
          "inputs": []
        },
        {
          "id": "make",
          "capability": {
            "id": "checkpoint.make",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Make a checkpoint now",
          "word": "make",
          "line": "/checkpoint make [<name...>]",
          "sentence": "A snapshot of the workspace's files as they are now is kept as a checkpoint (before a refactor, say), held longer than the automatic ones; nothing changes in the files.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Checkpoints of this workspace are kept by the terminal app."
          },
          "inputs": [
            {
              "id": "label",
              "label": "Name",
              "help": "What to call it",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": {
                "default": "",
                "defaultMeans": "a name made from the time"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "restore",
          "capability": {
            "id": "checkpoint.restore",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Put the files back to a checkpoint",
          "word": "restore",
          "line": "/checkpoint restore <checkpoint>",
          "sentence": "The workspace's files are put back the way they were at checkpoint {checkpoint}; the current files are kept as a checkpoint first, which a restore brings back, and the conversation is unchanged.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Checkpoints of this workspace are kept by the terminal app."
          },
          "inputs": [
            {
              "id": "checkpoint",
              "label": "Checkpoint",
              "help": "Your checkpoints, newest first",
              "kind": "choice",
              "choices": {
                "list": "checkpoints",
                "allowOther": {
                  "reason": "a number from the list, newest first, or a checkpoint id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "rewind",
          "capability": {
            "id": "checkpoint.rewind",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Go back to an earlier turn",
          "word": "rewind",
          "line": "/checkpoint rewind <turn> [<what goes back>]",
          "sentence": "What changed after turn {turn} is taken back ({scope}): messages after it are dropped and files go back to how they were then. Undoing the rewind brings them back only while no new message has been added.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It rewinds the conversation open in the terminal app."
          },
          "inputs": [
            {
              "id": "turn",
              "label": "Turn",
              "help": "The turns of this conversation, newest first",
              "kind": "choice",
              "choices": {
                "list": "checkpoint.turns",
                "allowOther": {
                  "reason": "a number from the list, newest first, or a turn id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "scope",
              "label": "What goes back",
              "help": "The files, the conversation, or both",
              "kind": "choice",
              "choices": [
                {
                  "value": "both",
                  "label": "Files and conversation"
                },
                {
                  "value": "files",
                  "label": "Files only",
                  "help": "The conversation stays as it is"
                },
                {
                  "value": "conversation",
                  "label": "Conversation only",
                  "help": "No file changes"
                }
              ],
              "required": {
                "default": "both",
                "defaultMeans": "files and conversation"
              },
              "typed": {
                "position": 2
              }
            }
          ]
        }
      ]
    },
    {
      "name": "clear",
      "title": "Start a fresh conversation",
      "summary": "Start a fresh conversation; the current one is saved as its own session",
      "group": "Conversation",
      "actions": [
        {
          "id": "clear",
          "capability": {
            "id": "conversation.clear",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Start a fresh conversation",
          "word": "",
          "line": "/clear",
          "sentence": "Starts over: the current conversation is saved as its own session and a fresh chat starts; /resume brings the saved one back.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It is the terminal app's open conversation."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "compact",
      "title": "Compact the conversation",
      "summary": "Summarise the older part of the conversation to free the context window",
      "group": "Conversation",
      "actions": [
        {
          "id": "compact",
          "capability": {
            "id": "conversation.compact",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Compact the conversation now",
          "word": "",
          "line": "/compact [<focus instructions...>]",
          "sentence": "The conversation is made shorter: the older messages are replaced by a summary, so the model has room again; \"See what compaction removed\" lists what each compaction removed.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It is the terminal program's open conversation."
          },
          "inputs": [
            {
              "id": "instructions",
              "label": "Focus instructions",
              "help": "Optional note telling compaction what to keep or focus on",
              "kind": "text",
              "freeTextReason": "Focus instructions for compaction are free-form notes written by the person.",
              "required": {
                "default": "",
                "defaultMeans": "compact with the default summary rubric"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        }
      ]
    },
    {
      "name": "fork",
      "title": "Continue in a copy",
      "summary": "Save a copy of this session and go on in the copy",
      "group": "Sessions",
      "actions": [
        {
          "id": "fork",
          "capability": {
            "id": "session.fork",
            "group": "sessions",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Continue in a copy of this session",
          "word": "",
          "line": "/fork [<name...>]",
          "sentence": "A copy of this chat is saved under the name given and you keep going in the copy; this session stays as it is now, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": [
            {
              "id": "name",
              "label": "Name",
              "help": "A name you choose",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": {
                "default": "",
                "defaultMeans": "fork-of- and this session's id"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        }
      ]
    },
    {
      "name": "help",
      "title": "Help",
      "summary": "The commands that remain and every key in one searchable list; everything else is in the menu",
      "group": "Shell",
      "actions": [
        {
          "id": "help",
          "capability": {
            "id": "system.help",
            "group": "system",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See the commands, every key and the menu",
          "word": "",
          "line": "/help [<about>]",
          "sentence": "Shows the few commands that remain and every key, says the menu reaches everything else, or shows one command's actions and lines.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It lists the commands and keys of the terminal program you are using."
          },
          "inputs": [
            {
              "id": "about",
              "label": "About",
              "help": "A command's name to see its actions and lines, or keys for every key",
              "kind": "text",
              "freeTextReason": "a command name as you type it, without the slash; or keys",
              "required": {
                "default": "",
                "defaultMeans": "the commands that remain and every key"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "login",
      "title": "Sign in to model providers",
      "summary": "Check provider login status or sign in via OpenAI Codex OAuth or GitHub Copilot device code.",
      "group": "System",
      "report": "login.status",
      "actions": [
        {
          "id": "login.status",
          "label": "Show provider login status",
          "word": "status",
          "line": "/login status",
          "sentence": "Show which OAuth and device-code provider logins are active on this machine.",
          "done": "Showed provider login status.",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Provider OAuth and device-code logins require direct owner interaction in the terminal."
          },
          "inputs": []
        },
        {
          "id": "login.copilot",
          "label": "Sign in to GitHub Copilot",
          "word": "copilot",
          "line": "/login copilot [--domain <github domain>]",
          "sentence": "Sign in to GitHub Copilot on {domain} using GitHub device code and store the credential {lasts}.",
          "done": "Signed in to GitHub Copilot on {domain} {lasts}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "ownerOnly": {
            "reason": "Signing in or out of provider accounts changes stored credentials.",
            "instead": "Ask the owner to run /login directly in the terminal."
          },
          "operator": {
            "terminalOnly": "Provider OAuth and device-code logins require direct owner interaction in the terminal."
          },
          "inputs": [
            {
              "id": "domain",
              "label": "GitHub domain",
              "help": "Optional GitHub Enterprise hostname (defaults to github.com).",
              "kind": "text",
              "freeTextReason": "GitHub Enterprise hostnames vary by organization.",
              "required": {
                "default": "github.com",
                "defaultMeans": "sign in against github.com"
              },
              "typed": {
                "flag": "--domain"
              }
            }
          ]
        },
        {
          "id": "login.openai",
          "label": "Sign in to OpenAI Codex",
          "word": "openai",
          "line": "/login openai",
          "sentence": "Start OpenAI Codex PKCE OAuth sign-in in your browser and store the session {lasts}.",
          "done": "Started OpenAI Codex OAuth sign-in {lasts}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "ownerOnly": {
            "reason": "Signing in or out of provider accounts changes stored credentials.",
            "instead": "Ask the owner to run /login directly in the terminal."
          },
          "operator": {
            "terminalOnly": "Provider OAuth and device-code logins require direct owner interaction in the terminal."
          },
          "inputs": []
        },
        {
          "id": "login.logout",
          "label": "Sign out of a provider",
          "word": "logout",
          "line": "/login logout <provider>",
          "sentence": "Remove stored {provider} sign-in credentials {lasts}.",
          "done": "Signed out of {provider} {lasts}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "ownerOnly": {
            "reason": "Signing in or out of provider accounts changes stored credentials.",
            "instead": "Ask the owner to run /login directly in the terminal."
          },
          "operator": {
            "terminalOnly": "Provider OAuth and device-code logins require direct owner interaction in the terminal."
          },
          "inputs": [
            {
              "id": "provider",
              "label": "Provider",
              "help": "Which provider login to clear.",
              "kind": "choice",
              "choices": [
                {
                  "value": "openai-codex",
                  "label": "OpenAI Codex OAuth"
                },
                {
                  "value": "github-copilot",
                  "label": "GitHub Copilot"
                }
              ],
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "mcp",
      "title": "MCP servers and tools",
      "summary": "Opens Tools and extensions, where your tool servers (MCP) are",
      "group": "Tools",
      "report": "see-servers",
      "actions": [
        {
          "id": "see-servers",
          "capability": {
            "id": "mcp.servers",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See your servers",
          "word": "servers",
          "line": "/mcp servers",
          "sentence": "Shows every tool server (MCP), whether it is connected, its trust level, role and tool rules.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": []
        },
        {
          "id": "see-tools",
          "capability": {
            "id": "mcp.tools",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See a server's tools",
          "word": "tools",
          "line": "/mcp tools [<server>]",
          "sentence": "Lists the tools {server} offers right now.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": {
                "default": "",
                "defaultMeans": "every server"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "add-server",
          "capability": {
            "id": "mcp.add",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Add a server",
          "word": "add",
          "line": "/mcp add <name> [--url <address>] [--trust <trust>] [--role <role>] [--scope <kept for>] [--path <folders it may use>]... [--host <sites it may reach>]... [--env <environment>]... [--header <request header>]... [-- <command>...]",
          "sentence": "{name} will be added to the {scope} MCP config and started, until you change it.",
          "done": "Added {name}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "remove-server",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.add\"",
              "inputs.start": "start",
              "inputs.command": "command",
              "inputs.address": "address",
              "inputs.name": "name",
              "inputs.trust": "trust",
              "inputs.role": "role",
              "inputs.scope": "scope",
              "inputs.path": "path",
              "inputs.host": "host",
              "inputs.env": "env",
              "inputs.header": "header"
            }
          },
          "inputs": [
            {
              "id": "start",
              "label": "How it starts",
              "help": "How do you start it?",
              "kind": "choice",
              "choices": [
                {
                  "value": "command",
                  "label": "A command on this computer"
                },
                {
                  "value": "url",
                  "label": "A web address"
                }
              ],
              "required": {
                "default": "command",
                "defaultMeans": "a command on this computer"
              },
              "typed": {
                "impliedBy": {
                  "input": "address",
                  "ifGiven": "url",
                  "ifNot": "command"
                }
              },
              "step": 1
            },
            {
              "id": "command",
              "label": "Command",
              "help": "The program to start and its own arguments, as you would type them",
              "kind": "list",
              "freeTextReason": "the program and its arguments",
              "required": true,
              "typed": {
                "tail": true
              },
              "step": 1,
              "showWhen": {
                "input": "start",
                "is": "command"
              }
            },
            {
              "id": "address",
              "label": "Address",
              "help": "The https:// address the server answers at",
              "kind": "text",
              "freeTextReason": "the address the server answers at",
              "required": true,
              "typed": {
                "flag": "--url"
              },
              "step": 1,
              "showWhen": {
                "input": "start",
                "is": "url"
              }
            },
            {
              "id": "name",
              "label": "Name",
              "help": "A short name you choose for it",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": true,
              "typed": {
                "position": 1
              },
              "step": 1
            },
            {
              "id": "trust",
              "label": "Trust",
              "help": "What happens to a call outside its limits",
              "kind": "choice",
              "choices": [
                {
                  "value": "ask-on-risk",
                  "label": "Act inside its limits without asking",
                  "help": "Calls inside its folders and sites go on as your permission mode allows; a call outside them is put to you, in every mode (YOLO too), and held for the end of the run in Just vibes. A server kept with no level set has this one.",
                  "risk": "loosens-a-protection"
                },
                {
                  "value": "constrained",
                  "label": "Refuse calls outside its limits",
                  "help": "Calls inside its folders and sites go on as your permission mode allows; a call outside them is refused without asking you."
                },
                {
                  "value": "blocked",
                  "label": "Refuse every call",
                  "help": "No tool of the server runs."
                },
                {
                  "value": "allow-all",
                  "label": "Do not hold it to its limits",
                  "help": "Every call goes on as your permission mode allows, inside its folders and sites or not. A project's own MCP file cannot set this.",
                  "risk": "loosens-a-protection"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "ask me about calls outside its limits"
              },
              "typed": {
                "flag": "--trust"
              },
              "step": 2
            },
            {
              "id": "role",
              "label": "Role",
              "help": "What kind of server it is",
              "kind": "choice",
              "choices": [
                {
                  "value": "general",
                  "label": "General"
                },
                {
                  "value": "docs",
                  "label": "Documentation"
                },
                {
                  "value": "filesystem",
                  "label": "Files"
                },
                {
                  "value": "git",
                  "label": "Git"
                },
                {
                  "value": "database",
                  "label": "Database"
                },
                {
                  "value": "browser",
                  "label": "Browser"
                },
                {
                  "value": "automation",
                  "label": "Automation"
                },
                {
                  "value": "ops",
                  "label": "Operations"
                },
                {
                  "value": "remote",
                  "label": "Remote machines"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "general"
              },
              "typed": {
                "flag": "--role"
              },
              "step": 2
            },
            {
              "id": "scope",
              "label": "Kept for",
              "help": "Which MCP config file keeps it",
              "kind": "choice",
              "choices": [
                {
                  "value": "project",
                  "label": "This project",
                  "help": "Kept in this project's .goodvibes/mcp.json; it starts once this folder is trusted."
                },
                {
                  "value": "global",
                  "label": "All your projects",
                  "help": "Kept in ~/.config/mcp/mcp.json.",
                  "risk": "loosens-a-protection"
                }
              ],
              "required": {
                "default": "project",
                "defaultMeans": "this project only"
              },
              "typed": {
                "flag": "--scope"
              },
              "step": 2
            },
            {
              "id": "path",
              "label": "Folders it may use",
              "help": "Folders, separated by commas",
              "kind": "path",
              "freeTextReason": "a folder on this machine",
              "required": {
                "default": "",
                "defaultMeans": "no folder limit: the folders it is called with are not checked"
              },
              "typed": {
                "flag": "--path",
                "repeats": true
              },
              "step": 2
            },
            {
              "id": "host",
              "label": "Sites it may reach",
              "help": "Host names, separated by commas",
              "kind": "text",
              "freeTextReason": "a host name such as api.github.com",
              "required": {
                "default": "",
                "defaultMeans": "no site limit: the addresses it is called with are not checked"
              },
              "typed": {
                "flag": "--host",
                "repeats": true
              },
              "step": 2
            },
            {
              "id": "env",
              "label": "Environment",
              "help": "NAME=VALUE for a command, separated by commas; hidden as you type",
              "kind": "secret",
              "required": {
                "default": "",
                "defaultMeans": "none"
              },
              "typed": {
                "flag": "--env",
                "repeats": true
              },
              "step": 2,
              "showWhen": {
                "input": "start",
                "is": "command"
              }
            },
            {
              "id": "header",
              "label": "Request header",
              "help": "Name=Value for a web address (an Authorization header); hidden as you type",
              "kind": "secret",
              "required": {
                "default": "",
                "defaultMeans": "none"
              },
              "typed": {
                "flag": "--header",
                "repeats": true
              },
              "step": 2,
              "showWhen": {
                "input": "start",
                "is": "url"
              }
            }
          ],
          "stepTitles": [
            "",
            "What may it do?"
          ]
        },
        {
          "id": "remove-server",
          "capability": {
            "id": "mcp.remove",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Remove a server",
          "word": "remove",
          "line": "/mcp remove <server> [--scope <from>]",
          "sentence": "{server}'s entry (its command, arguments, environment and trust) will be deleted from the {scope} MCP config and its tools stop being offered.",
          "done": "Removed {server}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.remove\"",
              "inputs.server": "server",
              "inputs.scope": "scope"
            }
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "scope",
              "label": "From",
              "help": "Which MCP config file to remove it from",
              "kind": "choice",
              "choices": [
                {
                  "value": "project",
                  "label": "This project",
                  "help": "Kept in this project's .goodvibes/mcp.json; it starts once this folder is trusted."
                },
                {
                  "value": "global",
                  "label": "All your projects",
                  "help": "Kept in ~/.config/mcp/mcp.json."
                }
              ],
              "required": {
                "default": "project",
                "defaultMeans": "this project only"
              },
              "typed": {
                "flag": "--scope"
              }
            }
          ]
        },
        {
          "id": "block-tool",
          "capability": {
            "id": "mcp.block",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Block a tool",
          "word": "block",
          "line": "/mcp block <server> <tool> [--keep]",
          "sentence": "Every call to {tool} on {server} will be refused {lasts}.",
          "done": "Blocked {tool} on {server} {lasts}.",
          "touches": "this-machine",
          "lasts": {
            "byInput": "lasts"
          },
          "risk": "none",
          "undoneBy": "unblock-tool",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "tool",
              "label": "Tool",
              "help": "Tools this server offers right now",
              "kind": "choice",
              "choices": {
                "list": "mcp.tools",
                "dependsOn": "server",
                "allowOther": {
                  "reason": "a tool the server has not listed (it is not connected now)"
                }
              },
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "lasts",
              "label": "How long",
              "help": "For this session, or kept with the server's settings",
              "kind": "choice",
              "choices": [
                {
                  "value": "session",
                  "label": "This session only",
                  "help": "Ends when you close this program.",
                  "lasts": "session"
                },
                {
                  "value": "kept",
                  "label": "Until I unblock it",
                  "help": "Kept with the server's entry in its MCP config, after a restart too.",
                  "lasts": "kept"
                }
              ],
              "required": {
                "default": "session",
                "defaultMeans": "this session only"
              },
              "typed": {
                "flag": "--keep",
                "switchOn": "kept"
              }
            }
          ]
        },
        {
          "id": "unblock-tool",
          "capability": {
            "id": "mcp.unblock",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Stop blocking a tool",
          "word": "unblock",
          "line": "/mcp unblock <server> <tool>",
          "sentence": "{tool} on {server} will be callable again, under {server}'s usual trust and limits, until you change it.",
          "done": "Stopped blocking {tool} on {server}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "loosens-a-protection",
          "riskWords": "loosens a protection",
          "ownerOnly": {
            "reason": "it loosens what a tool server may do",
            "instead": "Ask the owner to unblock it in Tools and extensions."
          },
          "undoneBy": "block-tool",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "tool",
              "label": "Tool",
              "help": "Tools blocked on this server",
              "kind": "choice",
              "choices": {
                "list": "mcp.tools.blocked",
                "dependsOn": "server"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "exempt-tool",
          "capability": {
            "id": "mcp.exempt",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Let a tool go beyond its server's limits",
          "button": "Let it go beyond",
          "word": "exempt",
          "line": "/mcp exempt <server> <tool>",
          "sentence": "Calls to {tool} on {server} will pass {server}'s folder and site limits until you change it. A block of {tool}, a held-back server or a server set to refuse every call still refuses it.",
          "done": "{tool} on {server} now goes past {server}'s limits, until you change it.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "loosens-a-protection",
          "riskWords": "loosens a protection",
          "ownerOnly": {
            "reason": "it loosens what a tool server may do",
            "instead": "Ask the owner; it is kept in the global MCP config."
          },
          "undoneBy": "unexempt-tool",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.exempt\"",
              "inputs.server": "server",
              "inputs.tool": "tool"
            }
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "tool",
              "label": "Tool",
              "help": "Tools this server offers right now",
              "kind": "choice",
              "choices": {
                "list": "mcp.tools",
                "dependsOn": "server",
                "allowOther": {
                  "reason": "a tool the server has not listed (it is not connected now)"
                }
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "unexempt-tool",
          "capability": {
            "id": "mcp.unexempt",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Make a tool follow its server's limits again",
          "button": "Make it follow",
          "word": "unexempt",
          "line": "/mcp unexempt <server> <tool>",
          "sentence": "Calls to {tool} on {server} will be held to {server}'s folder and site limits again, until you change it.",
          "done": "{tool} on {server} follows {server}'s limits again.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "exempt-tool",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.unexempt\"",
              "inputs.server": "server",
              "inputs.tool": "tool"
            }
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "tool",
              "label": "Tool",
              "help": "Tools that go past this server's limits",
              "kind": "choice",
              "choices": {
                "list": "mcp.tools.exempt",
                "dependsOn": "server"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "set-trust",
          "capability": {
            "id": "mcp.trust",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Set a server's trust level",
          "word": "trust",
          "line": "/mcp trust <server> <trust>",
          "sentence": "Sets {server}'s trust level to {mode} until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "restore-trust",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.trust\"",
              "inputs.server": "server",
              "inputs.mode": "mode"
            }
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "mode",
              "label": "Trust",
              "help": "What happens to a call outside its limits",
              "kind": "choice",
              "choices": [
                {
                  "value": "ask-on-risk",
                  "label": "Act inside its limits without asking",
                  "help": "Calls inside its folders and sites go on as your permission mode allows; a call outside them is put to you, in every mode (YOLO too), and held for the end of the run in Just vibes. A server kept with no level set has this one.",
                  "risk": "loosens-a-protection"
                },
                {
                  "value": "constrained",
                  "label": "Refuse calls outside its limits",
                  "help": "Calls inside its folders and sites go on as your permission mode allows; a call outside them is refused without asking you."
                },
                {
                  "value": "blocked",
                  "label": "Refuse every call",
                  "help": "No tool of the server runs."
                },
                {
                  "value": "allow-all",
                  "label": "Do not hold it to its limits",
                  "help": "Every call goes on as your permission mode allows, inside its folders and sites or not. A project's own MCP file cannot set this.",
                  "risk": "loosens-a-protection"
                }
              ],
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "restore-trust",
          "capability": {
            "id": "mcp.restore-trust",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Go back to the saved trust level",
          "word": "restore-trust",
          "line": "/mcp restore-trust <server>",
          "sentence": "{server} goes back to the trust level saved in its MCP config, which may allow more than the level set for this session, until you change it.",
          "done": "{server} is back on its saved trust level.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "loosens-a-protection",
          "riskWords": "loosens a protection",
          "ownerOnly": {
            "reason": "the saved level may allow more than the one set for this session",
            "instead": "Ask the owner to choose \"Go back to the saved trust level\" in Tools and extensions."
          },
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "set-role",
          "capability": {
            "id": "mcp.role",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Set a server's role",
          "word": "role",
          "line": "/mcp role <server> <role>",
          "sentence": "{server} will be treated as a {role} server until you change it.",
          "done": "{server} is a {role} server.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "restore-role",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.role\"",
              "inputs.server": "server",
              "inputs.role": "role"
            }
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "role",
              "label": "Role",
              "help": "What kind of server it is",
              "kind": "choice",
              "choices": [
                {
                  "value": "general",
                  "label": "General"
                },
                {
                  "value": "docs",
                  "label": "Documentation"
                },
                {
                  "value": "filesystem",
                  "label": "Files"
                },
                {
                  "value": "git",
                  "label": "Git"
                },
                {
                  "value": "database",
                  "label": "Database"
                },
                {
                  "value": "browser",
                  "label": "Browser"
                },
                {
                  "value": "automation",
                  "label": "Automation"
                },
                {
                  "value": "ops",
                  "label": "Operations"
                },
                {
                  "value": "remote",
                  "label": "Remote machines"
                }
              ],
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "restore-role",
          "capability": {
            "id": "mcp.restore-role",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Go back to the saved role",
          "word": "restore-role",
          "line": "/mcp restore-role <server>",
          "sentence": "{server} goes back to the role saved in its MCP config, until you change it.",
          "done": "{server} is back on its saved role.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "hold-back",
          "capability": {
            "id": "mcp.quarantine",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Hold back a server's tools for review",
          "word": "quarantine",
          "line": "/mcp quarantine <server> [<why...>]",
          "sentence": "{server}'s tools will not be offered {lasts}, until you accept them again.",
          "done": "Held back {server}'s tools.",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "none",
          "undoneBy": "accept-tools",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "reason",
              "label": "Why",
              "help": "A note you will see when you review it",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": {
                "default": "held back by you",
                "defaultMeans": "no note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "accept-tools",
          "capability": {
            "id": "mcp.accept-tools",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Accept a server's changed tools",
          "word": "accept-tools",
          "line": "/mcp accept-tools <server>",
          "sentence": "{server}'s changed tools will be accepted and offered again {lasts}.",
          "done": "Accepted {server}'s changed tools.",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "loosens-a-protection",
          "riskWords": "loosens a protection",
          "ownerOnly": {
            "reason": "it offers tools that changed since they were last accepted",
            "instead": "Ask the owner to accept them in Tools and extensions."
          },
          "undoneBy": "hold-back",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "Servers whose tools are held back",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers.held-back"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "reload",
          "capability": {
            "id": "mcp.reload",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Reconnect every server from its config",
          "word": "reload",
          "line": "/mcp reload",
          "sentence": "Every tool server of this program is read again from its config file and reconnected.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": []
        },
        {
          "id": "review",
          "capability": {
            "id": "mcp.review",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See which servers need attention",
          "word": "review",
          "line": "/mcp review",
          "sentence": "Shows the tool servers that are not connected or whose tools are held back, with what to do next.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": []
        },
        {
          "id": "repair",
          "capability": {
            "id": "mcp.repair",
            "group": "tools",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See how to fix a server",
          "word": "repair",
          "line": "/mcp repair [<server>]",
          "sentence": "Shows {server}'s state and the steps that fix it.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It acts on the tool server connections of the program holding the conversation."
          },
          "inputs": [
            {
              "id": "server",
              "label": "Server",
              "help": "The tool servers (MCP) you have",
              "kind": "choice",
              "choices": {
                "list": "mcp.servers"
              },
              "required": {
                "default": "",
                "defaultMeans": "the first one that needs attention"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "see-config-files",
          "capability": {
            "id": "mcp.files",
            "group": "tools",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See where servers are configured",
          "word": "files",
          "line": "/mcp files",
          "sentence": "Shows each MCP config file in use, whether it can be written, and which servers come from it.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"mcp.files\""
            }
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "memory",
      "title": "Memory and knowledge",
      "summary": "Opens Memory and knowledge: what the project remembers, your knowledge, what is known about you, and your templates",
      "group": "Knowledge",
      "actions": []
    },
    {
      "name": "model",
      "title": "Model",
      "summary": "Choose the model this conversation uses and the backup models, and read the list of models again",
      "group": "Models",
      "report": "see-models",
      "actions": [
        {
          "id": "choose",
          "label": "Choose a model",
          "word": "choose",
          "line": "/model choose",
          "sentence": "Opens the model picker: the Recommended short list first, each model with its price tier, and a tab for each job a model does.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The model picker is this terminal program's screen; the web UI has its own model menu."
          },
          "inputs": []
        },
        {
          "id": "see-models",
          "label": "See your model and the others you can use",
          "word": "list",
          "line": "/model list",
          "sentence": "Shows the model in use, its backup models, and every model you can switch to, by provider.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "models.list",
            "fields": {}
          },
          "inputs": []
        },
        {
          "id": "use",
          "label": "Switch this conversation's model",
          "word": "use",
          "line": "/model use <model>",
          "sentence": "This conversation uses {model} from its next message. The default model for new conversations is not changed: that is \"make it the default\" in Models and providers.",
          "done": "",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "none",
          "operator": {
            "terminalOnly": "This conversation's model is the terminal program's; the default model every program starts with is set in Models and providers."
          },
          "inputs": [
            {
              "id": "model",
              "label": "Model",
              "help": "The models you can switch to",
              "kind": "choice",
              "choices": {
                "list": "models"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "refresh",
          "label": "Read the list of models again",
          "word": "refresh",
          "line": "/model refresh",
          "sentence": "Asks every provider you have set up for its models again, here and on the daemon, and says for each how many it has or why its list could not be read.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "models.refresh",
            "fields": {}
          },
          "inputs": []
        },
        {
          "id": "add-backup",
          "capability": {
            "id": "model.backup",
            "group": "models",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Add a backup model",
          "word": "backup",
          "line": "/model backup <model>",
          "sentence": "When a turn fails on your model, it moves to {model} (after any backups already listed), in every program, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "remove-backup",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"model.backup\"",
              "inputs.model": "model"
            }
          },
          "inputs": [
            {
              "id": "model",
              "label": "Model",
              "help": "The model a turn moves to when yours fails",
              "kind": "choice",
              "choices": {
                "list": "models"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "remove-backup",
          "capability": {
            "id": "model.drop-backup",
            "group": "models",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Stop falling back to a backup model",
          "word": "drop-backup",
          "line": "/model drop-backup <backup model>",
          "sentence": "A turn that fails will no longer fall back to {model}, in any program, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "add-backup",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"model.drop-backup\"",
              "inputs.model": "model"
            }
          },
          "inputs": [
            {
              "id": "model",
              "label": "Backup model",
              "help": "Your backup models",
              "kind": "choice",
              "choices": {
                "list": "models.backups"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "panel",
      "title": "Plugin panels",
      "summary": "Open or list declarative panels registered by plugins.",
      "group": "Tools",
      "report": "panel.open",
      "actions": [
        {
          "id": "panel.open",
          "label": "Open a plugin panel",
          "word": "open",
          "line": "/panel open [<panel id>]",
          "sentence": "Open plugin panel {id} {lasts}.",
          "done": "Opened plugin panel {id} {lasts}.",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Plugin panels belong to the active terminal program."
          },
          "inputs": [
            {
              "id": "id",
              "label": "Panel ID",
              "help": "The identifier of the plugin panel to open.",
              "kind": "text",
              "freeTextReason": "Plugin panel identifiers are defined by installed plugins.",
              "required": {
                "default": "",
                "defaultMeans": "the first registered plugin panel"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "panel.list",
          "label": "List registered plugin panels",
          "word": "list",
          "line": "/panel list",
          "sentence": "List every declarative panel currently registered by plugins.",
          "done": "Listed registered plugin panels.",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Plugin panels belong to the active terminal program."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "permissions",
      "title": "Permissions",
      "summary": "See which permission settings are in force, and the rules that decide calls without asking",
      "group": "Permissions",
      "report": "mode",
      "actions": [
        {
          "id": "mode",
          "capability": {
            "id": "permissions.mode",
            "group": "safety",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See what GoodVibes asks you about now, and why",
          "word": "mode",
          "line": "/permissions mode",
          "sentence": "Shows the permission mode in force: what GoodVibes asks you before it runs a command or changes a file, why it differs from the one you chose, and the setting that changes it.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It reads the permissions of the terminal app's own conversation."
          },
          "inputs": []
        },
        {
          "id": "show",
          "capability": {
            "id": "permissions.show",
            "group": "safety",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See the permission settings in force",
          "word": "show",
          "line": "/permissions show",
          "sentence": "Shows the permission mode and settings in force, where each comes from, and how many rules there are.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It reads the permissions of the terminal app's own conversation."
          },
          "inputs": []
        },
        {
          "id": "rules",
          "capability": {
            "id": "permissions.rules",
            "group": "safety",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See the permission rules",
          "word": "rules",
          "line": "/permissions rules",
          "sentence": "Lists every rule that decides a call here without asking: this project's and those of every project, what each covers, allow or deny.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"permissions.rules\""
            }
          },
          "inputs": []
        },
        {
          "id": "never",
          "capability": {
            "id": "permissions.never",
            "group": "safety",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Never run a command",
          "word": "never",
          "line": "/permissions never <command...>",
          "sentence": "Every tool is refused a command that runs \"{command}\", in every permission mode and every project, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "revoke",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"permissions.never\"",
              "inputs.command": "command"
            }
          },
          "inputs": [
            {
              "id": "command",
              "label": "Command",
              "help": "The command, as it starts (git push)",
              "kind": "text",
              "freeTextReason": "a command as you would type it",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "add",
          "capability": {
            "id": "permissions.add",
            "group": "safety",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Add a permission rule: always allow, ask or refuse",
          "word": "add",
          "line": "/permissions add <then> <for> <which...>",
          "sentence": "In this project, until you change it, a call that matches (For: {kind}; Which: {target}) gets: {effect}.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "revoke",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"permissions.add\"",
              "inputs.effect": "effect",
              "inputs.kind": "kind",
              "inputs.target": "target"
            }
          },
          "inputs": [
            {
              "id": "effect",
              "label": "Then",
              "help": "What happens to a matching call",
              "kind": "choice",
              "choices": [
                {
                  "value": "allow",
                  "label": "Run it without asking",
                  "risk": "loosens-a-protection"
                },
                {
                  "value": "ask",
                  "label": "Ask me"
                },
                {
                  "value": "deny",
                  "label": "Refuse it"
                }
              ],
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "kind",
              "label": "For",
              "help": "What the rule covers",
              "kind": "choice",
              "choices": [
                {
                  "value": "command",
                  "label": "This exact command"
                },
                {
                  "value": "class",
                  "label": "Every command starting with a word"
                },
                {
                  "value": "path",
                  "label": "Writing and editing under a folder"
                },
                {
                  "value": "tool",
                  "label": "Every call of a tool"
                }
              ],
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "target",
              "label": "Which",
              "help": "The command, word, folder or tool",
              "kind": "text",
              "freeTextReason": "a command, word, folder or tool name",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "revoke",
          "capability": {
            "id": "permissions.revoke",
            "group": "safety",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Remove a permission rule",
          "word": "revoke",
          "line": "/permissions revoke <rule>",
          "sentence": "{rule} is removed, so a call it covered is decided as usual again (it may run, or be asked), until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "ownerOnly": {
            "reason": "a rule may be what stops a command from running",
            "instead": "Ask the owner to remove it under Permissions and safety."
          },
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"permissions.revoke\"",
              "inputs.rule": "rule"
            }
          },
          "inputs": [
            {
              "id": "rule",
              "label": "Rule",
              "help": "The rules in force",
              "kind": "choice",
              "choices": {
                "list": "permissions.rules"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "quit",
      "title": "Quit",
      "summary": "Close this program",
      "group": "Shell",
      "actions": [
        {
          "id": "quit",
          "capability": {
            "id": "system.quit",
            "group": "system",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Close this program",
          "word": "",
          "line": "/quit",
          "sentence": "This program closes; work the daemon runs goes on without it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "ownerOnly": {
            "reason": "it closes the program you are using",
            "instead": "Say that the work is done; the owner closes the program."
          },
          "operator": {
            "terminalOnly": "It closes the terminal program you are using."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "redo",
      "title": "Redo",
      "summary": "Bring back what was undone last",
      "group": "Conversation",
      "actions": [
        {
          "id": "redo",
          "capability": {
            "id": "conversation.redo",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Redo the step undone last",
          "word": "",
          "line": "/redo [<what>]",
          "sentence": "The step of the kind chosen that was undone last is brought back.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It is the terminal program's open conversation."
          },
          "inputs": [
            {
              "id": "what",
              "label": "What",
              "help": "What to bring back",
              "kind": "choice",
              "choices": [
                {
                  "value": "turn",
                  "label": "The turn undone last",
                  "help": "Your message and its answer come back"
                },
                {
                  "value": "file",
                  "label": "The file change undone last",
                  "help": "The files it changed are written again"
                },
                {
                  "value": "set-aside",
                  "label": "Set aside a blocked file change",
                  "help": "A later change blocks it; set it aside without changing a file"
                },
                {
                  "value": "rewind",
                  "label": "The rewind undone last",
                  "help": "The last checkpoint rewind that was undone is applied again"
                }
              ],
              "required": {
                "default": "turn",
                "defaultMeans": "the turn undone last"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "reload",
      "title": "Reload extensions and themes",
      "summary": "Live-reload plugins, skills, prompt templates, custom themes, and hooks.",
      "group": "Tools",
      "report": "reload.all",
      "actions": [
        {
          "id": "reload.all",
          "label": "Reload plugins, skills, templates, themes, and hooks",
          "word": "all",
          "line": "/reload all",
          "sentence": "Reload plugins, skills, prompt templates, custom themes, and hooks {lasts}.",
          "done": "Reloaded runtime extensions {lasts}.",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "none",
          "operator": {
            "terminalOnly": "Live runtime reload applies to the active terminal program."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "resume",
      "title": "Resume a session",
      "summary": "Continue a saved session here",
      "group": "Sessions",
      "actions": [
        {
          "id": "resume",
          "capability": {
            "id": "session.resume",
            "group": "sessions",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Resume a saved session",
          "word": "",
          "line": "/resume <session> [--force]",
          "sentence": "You go back to {session}: this conversation is set aside and that one continues here, with its messages, model and agent records.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": [
            {
              "id": "session",
              "label": "Session",
              "help": "Your saved sessions, newest first",
              "kind": "choice",
              "choices": {
                "list": "sessions.saved",
                "allowOther": {
                  "reason": "a session id, the start of one, or its title"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "force",
              "label": "If it is open elsewhere",
              "help": "Another running terminal may have it open",
              "kind": "choice",
              "choices": [
                {
                  "value": "no",
                  "label": "Stop and say so"
                },
                {
                  "value": "yes",
                  "label": "Have it handed over here",
                  "help": "That terminal saves it and lets go first, through the daemon both are attached to."
                }
              ],
              "required": {
                "default": "no",
                "defaultMeans": "stop and say so"
              },
              "typed": {
                "flag": "--force",
                "switchOn": "yes"
              }
            }
          ]
        }
      ]
    },
    {
      "name": "retry",
      "title": "Ask again",
      "summary": "Send your last message again, as it was or changed",
      "group": "Conversation",
      "actions": [
        {
          "id": "retry",
          "capability": {
            "id": "conversation.retry",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Send the last message again",
          "word": "",
          "line": "/retry [<changed message...>]",
          "sentence": "Asks again: your last message, the same question, is sent again (changed, when you typed a new one) and answered as a new turn.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It is the terminal program's open conversation."
          },
          "inputs": [
            {
              "id": "message",
              "label": "Changed message",
              "help": "What to send instead",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "the last message as it was"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        }
      ]
    },
    {
      "name": "settings",
      "title": "Settings",
      "summary": "See and change every setting",
      "group": "Settings",
      "report": "open",
      "actions": [
        {
          "id": "open",
          "label": "Open settings",
          "word": "open",
          "line": "/settings open [<where...>]",
          "sentence": "Opens settings at {where}.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Done from a terminal app."
          },
          "inputs": [
            {
              "id": "where",
              "label": "Where",
              "help": "A topic, a setting, or words to search for",
              "kind": "text",
              "freeTextReason": "Any words: a topic, a setting's name or key, or what it does.",
              "required": {
                "default": "",
                "defaultMeans": "the first topic"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "list",
          "capability": {
            "id": "settings.list",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "List my settings, or the settings that mention some words",
          "word": "list",
          "line": "/settings list [--program <program>] [<matching...>]",
          "sentence": "Shows every setting whose name, key or description mentions {words}, with its value, as the program reads it.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"settings.list\"",
              "inputs.words": "words",
              "inputs.program": "program"
            }
          },
          "inputs": [
            {
              "id": "words",
              "label": "Matching",
              "help": "Words a setting's name, key or description must hold",
              "kind": "text",
              "freeTextReason": "any words to narrow the list",
              "required": {
                "default": "",
                "defaultMeans": "every setting"
              },
              "typed": {
                "tail": true
              }
            },
            {
              "id": "program",
              "label": "Program",
              "help": "Whose settings: filled by the terminal program asking; a caller with none chooses",
              "kind": "choice",
              "choices": [
                {
                  "value": "tui",
                  "label": "The terminal app"
                },
                {
                  "value": "agent",
                  "label": "The Agent"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "the program asking"
              },
              "typed": {
                "flag": "--program"
              },
              "showWhen": {
                "suppliedBy": "the program asking"
              }
            }
          ]
        },
        {
          "id": "get",
          "capability": {
            "id": "settings.get",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "What a setting is set to: see its value",
          "word": "get",
          "line": "/settings get <setting> [--program <program>]",
          "sentence": "Shows what one GoodVibes setting ({key}) is set to: its value, where the value is set, and what the setting does.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"settings.get\"",
              "inputs.key": "key",
              "inputs.program": "program"
            }
          },
          "inputs": [
            {
              "id": "key",
              "label": "Setting",
              "help": "The setting, by its name",
              "kind": "choice",
              "choices": {
                "list": "settings",
                "allowOther": {
                  "reason": "a setting this build has added beyond the list, typed as its key"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "program",
              "label": "Program",
              "help": "Whose settings: filled by the terminal program asking; a caller with none chooses",
              "kind": "choice",
              "choices": [
                {
                  "value": "tui",
                  "label": "The terminal app"
                },
                {
                  "value": "agent",
                  "label": "The Agent"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "the program asking"
              },
              "typed": {
                "flag": "--program"
              },
              "showWhen": {
                "input": "key",
                "isNoneOf": [
                  "provider.reasoningEffort",
                  "provider.model",
                  "provider.harness",
                  "provider.harnesses",
                  "provider.optimizerMode",
                  "provider.optimizerPinnedModel",
                  "behavior.budgetAlertUsd",
                  "storage.codeIndexEnabled",
                  "storage.automaticProjectsFolder",
                  "storage.secretProviders.onePasswordCli",
                  "storage.secretProviders.bitwardenCli",
                  "storage.secretProviders.bitwardenAppDataDir",
                  "storage.secretProviders.bitwardenSessionEnv",
                  "storage.secretProviders.bwsCli",
                  "storage.secretProviders.bwsAccessTokenEnv",
                  "storage.secretProviders.bwsConfigFile",
                  "storage.secretProviders.bwsServerUrl",
                  "permissions.mode",
                  "sandbox.enabled",
                  "sandbox.mcpIsolation",
                  "automation.enabled",
                  "automation.maxConcurrentRuns",
                  "automation.runHistoryLimit",
                  "automation.defaultTimeoutMs",
                  "automation.catchUpWindowMinutes",
                  "automation.failureCooldownMs",
                  "automation.deleteAfterRun",
                  "checkin.enabled",
                  "checkin.cadence",
                  "checkin.deliveryChannel",
                  "checkin.quietHours",
                  "controlPlane.enabled",
                  "controlPlane.gateway",
                  "controlPlane.hostMode",
                  "controlPlane.host",
                  "controlPlane.port",
                  "controlPlane.publicBaseUrl",
                  "controlPlane.streamMode",
                  "controlPlane.trustProxy",
                  "controlPlane.openaiCompatible.enabled",
                  "controlPlane.openaiCompatible.pathPrefix",
                  "controlPlane.webui.serve",
                  "controlPlane.webui.bundleDir",
                  "controlPlane.cors.enabled",
                  "controlPlane.cors.allowedOrigins",
                  "controlPlane.tls.mode",
                  "controlPlane.tls.certFile",
                  "controlPlane.tls.keyFile",
                  "controlPlane.lanHttps.enabled",
                  "controlPlane.lanHttps.port",
                  "httpListener.hostMode",
                  "httpListener.host",
                  "httpListener.port",
                  "httpListener.trustProxy",
                  "httpListener.trustCloudflare",
                  "httpListener.tls.mode",
                  "httpListener.tls.certFile",
                  "httpListener.tls.keyFile",
                  "web.enabled",
                  "web.hostMode",
                  "web.host",
                  "web.port",
                  "web.publicBaseUrl",
                  "web.staticAssetsDir",
                  "secureAddress.certificate",
                  "secureAddress.domain",
                  "secureAddress.dnsProvider",
                  "secureAddress.acmeDirectory",
                  "secureAddress.certFile",
                  "secureAddress.keyFile",
                  "conversationGate.mode",
                  "conversationGate.proposalTtlMs",
                  "conversationGate.maxPendingProposals",
                  "hostedSessions.detachPolicy",
                  "hostedSessions.maxSessions",
                  "hostedSessions.maxMessagesPerSession",
                  "hostedSessions.terminatedRetentionMs",
                  "hostedSessions.attachmentTtlMs",
                  "hostedSessions.promoteInboundConversations",
                  "hostedSessions.routeConversationTurns",
                  "atRest.redactionEnabled",
                  "atRest.retentionMaxAgeDays",
                  "atRest.retentionMaxTotalMb",
                  "payments.enabled",
                  "payments.confirmEveryPurchase",
                  "payments.defaultCardId",
                  "payments.currency",
                  "payments.cvvHandling",
                  "payments.budget.dailyItem",
                  "payments.budget.dailyOverage",
                  "payments.budget.perPurchaseCeilingEnabled",
                  "payments.budget.perPurchaseCeiling",
                  "payments.budget.overageToleranceEnabled",
                  "payments.budget.overageToleranceDailyAllowance",
                  "payments.shipping.preferredTier",
                  "payments.billingAddress.name",
                  "payments.billingAddress.line1",
                  "payments.billingAddress.line2",
                  "payments.billingAddress.city",
                  "payments.billingAddress.region",
                  "payments.billingAddress.postalCode",
                  "payments.billingAddress.country",
                  "payments.shippingAddress.name",
                  "payments.shippingAddress.line1",
                  "payments.shippingAddress.line2",
                  "payments.shippingAddress.city",
                  "payments.shippingAddress.region",
                  "payments.shippingAddress.postalCode",
                  "payments.shippingAddress.country",
                  "payments.windows.vetoMinutes",
                  "payments.windows.approvalMinutes",
                  "payments.majorRetailersAdditional",
                  "payments.majorRetailersExcluded",
                  "payments.ebayMinSellerFeedbackCount",
                  "payments.ebayMinSellerPositivePercent",
                  "payments.notifyChannels",
                  "daemon.timezone",
                  "power.keepAwake",
                  "profile.enabled",
                  "profile.autonomousWrites",
                  "profile.discloseWrites",
                  "profile.injectOpenTier",
                  "profile.discloseClosedTierReads",
                  "profile.consumerFallback",
                  "profile.reloadThrottleMs",
                  "profile.path",
                  "profile.conversationalCapture",
                  "profile.ownerChannels",
                  "occasions.enabled",
                  "occasions.leadDays",
                  "occasions.activeHours",
                  "occasions.nudgeChannel",
                  "occasions.cadenceDays",
                  "occasions.awayAdjust",
                  "occasions.calendarMirror",
                  "occasions.suppressMirroredNudges",
                  "occasions.interviewQuestions",
                  "occasions.giftHistoryYears",
                  "occasions.sweepIntervalMinutes",
                  "voice.local.sttEngine",
                  "voice.local.sttBinary",
                  "voice.local.sttModelPath",
                  "voice.local.ttsEngine",
                  "voice.local.ttsBinary",
                  "voice.local.ttsModelPath",
                  "device.capabilities.mode",
                  "device.capabilities.allowAlwaysOffer",
                  "device.capabilities.requestTimeoutSeconds",
                  "device.location.precision",
                  "device.clipboard.readMode",
                  "device.capture.retentionHours",
                  "device.capture.maxArtifacts",
                  "device.capture.sweepIntervalMinutes",
                  "device.grants.expiryDays",
                  "device.grants.maxPerNode",
                  "device.grants.auditRetentionDays",
                  "device.nodes.maxPaired",
                  "push.vapidSubject",
                  "push.subscriptions.warnAbovePerPrincipal",
                  "push.subscriptions.failureThreshold",
                  "cluster.enabled",
                  "cluster.heartbeatSeconds",
                  "cluster.masterTimeoutSeconds",
                  "cluster.bootProbeSeconds",
                  "cluster.port",
                  "cluster.multicastGroup",
                  "cluster.secret",
                  "cluster.keyRotationHours",
                  "cluster.keyRotationGraceMinutes",
                  "cluster.beaconSeconds",
                  "cluster.rosterGossipSeconds",
                  "cluster.revocationRetentionMinutes",
                  "cluster.nodeName",
                  "surfaces.hostedInboxScreening",
                  "surfaces.slack.enabled",
                  "surfaces.slack.signingSecret",
                  "surfaces.slack.botToken",
                  "surfaces.slack.appToken",
                  "surfaces.slack.defaultChannel",
                  "surfaces.slack.workspaceId",
                  "surfaces.slack.inboxUserId",
                  "surfaces.slack.inboxTagging",
                  "surfaces.discord.enabled",
                  "surfaces.discord.publicKey",
                  "surfaces.discord.botToken",
                  "surfaces.discord.applicationId",
                  "surfaces.discord.inboxBotUserId",
                  "surfaces.discord.inboxChannelIds",
                  "surfaces.discord.inboxTagging",
                  "surfaces.discord.defaultChannelId",
                  "surfaces.discord.guildId",
                  "surfaces.ntfy.enabled",
                  "surfaces.ntfy.baseUrl",
                  "surfaces.ntfy.topic",
                  "surfaces.ntfy.chatTopic",
                  "surfaces.ntfy.agentTopic",
                  "surfaces.ntfy.remoteTopic",
                  "surfaces.ntfy.token",
                  "surfaces.ntfy.defaultPriority",
                  "surfaces.webhook.enabled",
                  "surfaces.webhook.defaultTarget",
                  "surfaces.webhook.timeoutMs",
                  "surfaces.webhook.secret",
                  "surfaces.homeassistant.enabled",
                  "surfaces.homeassistant.instanceUrl",
                  "surfaces.homeassistant.accessToken",
                  "surfaces.homeassistant.webhookSecret",
                  "surfaces.homeassistant.defaultConversationId",
                  "surfaces.homeassistant.deviceId",
                  "surfaces.homeassistant.deviceName",
                  "surfaces.homeassistant.eventType",
                  "surfaces.homeassistant.remoteSessionTtlMs",
                  "surfaces.telegram.enabled",
                  "surfaces.telegram.botToken",
                  "surfaces.telegram.webhookSecret",
                  "surfaces.telegram.defaultChatId",
                  "surfaces.telegram.botUsername",
                  "surfaces.telegram.discoveredBotTokenId",
                  "surfaces.telegram.mode",
                  "surfaces.googleChat.enabled",
                  "surfaces.googleChat.webhookUrl",
                  "surfaces.googleChat.verificationToken",
                  "surfaces.googleChat.appId",
                  "surfaces.googleChat.spaceId",
                  "surfaces.signal.enabled",
                  "surfaces.signal.bridgeUrl",
                  "surfaces.signal.account",
                  "surfaces.signal.token",
                  "surfaces.signal.defaultRecipient",
                  "surfaces.whatsapp.enabled",
                  "surfaces.whatsapp.provider",
                  "surfaces.whatsapp.bridgeUrl",
                  "surfaces.whatsapp.accessToken",
                  "surfaces.whatsapp.verifyToken",
                  "surfaces.whatsapp.signingSecret",
                  "surfaces.whatsapp.phoneNumberId",
                  "surfaces.whatsapp.businessAccountId",
                  "surfaces.whatsapp.defaultRecipient",
                  "surfaces.telephony.enabled",
                  "surfaces.telephony.provider",
                  "surfaces.telephony.mode",
                  "surfaces.telephony.bridgeUrl",
                  "surfaces.telephony.token",
                  "surfaces.telephony.accountSid",
                  "surfaces.telephony.authToken",
                  "surfaces.telephony.fromNumber",
                  "surfaces.telephony.defaultRecipient",
                  "surfaces.telephony.webhookSecret",
                  "surfaces.telephony.voiceLanguage",
                  "surfaces.imessage.enabled",
                  "surfaces.imessage.bridgeUrl",
                  "surfaces.imessage.account",
                  "surfaces.imessage.token",
                  "surfaces.imessage.defaultChatId",
                  "surfaces.msteams.enabled",
                  "surfaces.msteams.appId",
                  "surfaces.msteams.appPassword",
                  "surfaces.msteams.webhookSecret",
                  "surfaces.msteams.tenantId",
                  "surfaces.msteams.serviceUrl",
                  "surfaces.msteams.botId",
                  "surfaces.msteams.defaultConversationId",
                  "surfaces.msteams.defaultChannelId",
                  "surfaces.bluebubbles.enabled",
                  "surfaces.bluebubbles.serverUrl",
                  "surfaces.bluebubbles.password",
                  "surfaces.bluebubbles.account",
                  "surfaces.bluebubbles.defaultChatGuid",
                  "surfaces.mattermost.enabled",
                  "surfaces.mattermost.baseUrl",
                  "surfaces.mattermost.botToken",
                  "surfaces.mattermost.webhookSecret",
                  "surfaces.mattermost.teamId",
                  "surfaces.mattermost.defaultChannelId",
                  "surfaces.matrix.enabled",
                  "surfaces.matrix.homeserverUrl",
                  "surfaces.matrix.accessToken",
                  "surfaces.matrix.webhookSecret",
                  "surfaces.matrix.userId",
                  "surfaces.matrix.defaultRoomId",
                  "surfaces.email.host",
                  "surfaces.email.user",
                  "surfaces.email.from",
                  "surfaces.email.password",
                  "surfaces.email.inboxTagging",
                  "surfaces.email.imap.host",
                  "surfaces.email.imap.port",
                  "surfaces.email.imap.user",
                  "surfaces.email.imap.password",
                  "surfaces.email.imap.secure",
                  "surfaces.email.imap.mailbox",
                  "surfaces.email.imap.draftsMailbox",
                  "surfaces.email.smtp.host",
                  "surfaces.email.smtp.port",
                  "surfaces.email.smtp.password",
                  "surfaces.email.smtp.secure",
                  "surfaces.email.inbound.enabled",
                  "surfaces.email.inbound.accounts",
                  "surfaces.email.inbound.mailboxes",
                  "surfaces.email.inbound.source",
                  "surfaces.email.inbound.gmailPollSecondsExpecting",
                  "surfaces.email.inbound.gmailPollSecondsIdle",
                  "surfaces.email.inbound.mode",
                  "surfaces.email.inbound.pollIntervalSeconds",
                  "surfaces.email.inbound.idleReissueMinutes",
                  "surfaces.email.inbound.reconnect.maxBackoffSeconds",
                  "surfaces.email.inbound.notice.route",
                  "surfaces.email.inbound.notice.mode",
                  "surfaces.email.inbound.expectationWindowMinutes",
                  "surfaces.email.inbound.dedupTtlMinutes",
                  "surfaces.email.inbound.retentionDays",
                  "surfaces.email.inbound.maxRecords",
                  "surfaces.email.inbound.capabilityRecheckMinutes",
                  "surfaces.email.inbound.onInsufficientCapability",
                  "surfaces.calendar.caldavUrl",
                  "surfaces.calendar.caldavUser",
                  "surfaces.calendar.caldavPassword",
                  "surfaces.calendar.defaultCalendarId",
                  "surfaces.calendar.calendars",
                  "surfaces.slack.setupVersion",
                  "surfaces.discord.setupVersion",
                  "surfaces.ntfy.setupVersion",
                  "surfaces.webhook.setupVersion",
                  "surfaces.homeassistant.setupVersion",
                  "surfaces.telegram.setupVersion",
                  "surfaces.googleChat.setupVersion",
                  "surfaces.signal.setupVersion",
                  "surfaces.whatsapp.setupVersion",
                  "surfaces.telephony.setupVersion",
                  "surfaces.imessage.setupVersion",
                  "surfaces.msteams.setupVersion",
                  "surfaces.bluebubbles.setupVersion",
                  "surfaces.mattermost.setupVersion",
                  "surfaces.matrix.setupVersion",
                  "watchers.enabled",
                  "watchers.pollIntervalMs",
                  "watchers.heartbeatIntervalMs",
                  "watchers.ciPollIntervalMs",
                  "watchers.recoveryWindowMinutes",
                  "service.enabled",
                  "service.autostart",
                  "service.restartOnFailure",
                  "service.platform",
                  "service.serviceName",
                  "service.logPath",
                  "network.privateDeliveryHosts",
                  "relay.enabled",
                  "relay.url",
                  "relay.rendezvousId",
                  "relay.label",
                  "relay.requireStepUpForMutations",
                  "cloudflare.enabled",
                  "cloudflare.freeTierMode",
                  "cloudflare.accountId",
                  "cloudflare.aiGatewayId",
                  "cloudflare.apiTokenRef",
                  "cloudflare.zoneId",
                  "cloudflare.zoneName",
                  "cloudflare.workerName",
                  "cloudflare.workerSubdomain",
                  "cloudflare.workerHostname",
                  "cloudflare.workerBaseUrl",
                  "cloudflare.daemonBaseUrl",
                  "cloudflare.daemonHostname",
                  "cloudflare.workerTokenRef",
                  "cloudflare.workerClientTokenRef",
                  "cloudflare.workerCron",
                  "cloudflare.queueName",
                  "cloudflare.deadLetterQueueName",
                  "cloudflare.tunnelName",
                  "cloudflare.tunnelId",
                  "cloudflare.tunnelTokenRef",
                  "cloudflare.accessAppId",
                  "cloudflare.accessServiceTokenId",
                  "cloudflare.accessServiceTokenRef",
                  "cloudflare.kvNamespaceName",
                  "cloudflare.kvNamespaceId",
                  "cloudflare.durableObjectNamespaceName",
                  "cloudflare.durableObjectNamespaceId",
                  "cloudflare.r2BucketName",
                  "cloudflare.secretsStoreName",
                  "cloudflare.secretsStoreId",
                  "cloudflare.maxQueueOpsPerDay",
                  "watchers.triggers.enabled",
                  "watchers.triggers.backoffLadderMs",
                  "watchers.triggers.breakerStrikes",
                  "watchers.triggers.defaultCheckIntervalMs",
                  "watchers.triggers.probeTimeoutMs",
                  "watchers.triggers.maxConcurrentChecks",
                  "watchers.triggers.observationRingSize",
                  "watchers.triggers.runHistoryLimit",
                  "watchers.triggers.eventLogLimit",
                  "watchers.triggers.eventLogTtlHours",
                  "watchers.triggers.sweepIntervalMs",
                  "watchers.triggers.supervisionTickMs",
                  "watchers.triggers.streamQueueLimit",
                  "watchers.triggers.streamBatchLines",
                  "watchers.triggers.streamBatchIntervalMs",
                  "watchers.triggers.onExitMaxDurationMs",
                  "watchers.triggers.onExitStdin",
                  "watchers.triggers.outputTailBytes",
                  "update.auto",
                  "update.autoUpdateAtLaunch",
                  "danger.httpListener",
                  "judgment.volumeMonitor",
                  "judgment.policy",
                  "judgment.endpoint",
                  "judgment.keySource",
                  "judgment.keyName",
                  "judgment.model",
                  "judgment.backend",
                  "judgment.fallbacks",
                  "judgment.timeoutMs",
                  "judgment.setAside",
                  "judgment.noDecisionModel",
                  "integrations.routeBinding",
                  "integrations.deliveryTracking",
                  "integrations.delivery.maxRetries",
                  "integrations.delivery.initialDelayMs",
                  "integrations.delivery.maxDelayMs",
                  "integrations.delivery.maxDlqSize",
                  "integrations.delivery.sloEnforced",
                  "agents.harness",
                  "agents.modelPool",
                  "pricing.modelPrices",
                  "calendar.google.clientId",
                  "calendar.google.clientSecretRef",
                  "calendar.google.icsUrl",
                  "calendar.microsoft.clientId",
                  "calendar.microsoft.clientSecretRef",
                  "google.oauth.projectId",
                  "google.oauth.publishingStatus",
                  "provider.fallbackModels",
                  "cluster.peers",
                  "conversationGate.gatedSurfaces",
                  "notifications.webhookUrls",
                  "surfaces.email.imap.authservIds",
                  "worktree.setup.commands",
                  "worktree.setup.carryOverGlobs"
                ]
              }
            }
          ]
        },
        {
          "id": "set",
          "capability": {
            "id": "settings.set",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Change a setting to a new value",
          "word": "set",
          "line": "/settings set <setting> [--program <program>] <value...>",
          "sentence": "The setting {key} will hold the value given {lasts}; a password or key goes to the secret store, never into a settings file.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "reset",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"settings.set\"",
              "inputs.key": "key",
              "inputs.value": "value",
              "inputs.program": "program"
            }
          },
          "inputs": [
            {
              "id": "key",
              "label": "Setting",
              "help": "The setting, by its name",
              "kind": "choice",
              "choices": {
                "list": "settings",
                "allowOther": {
                  "reason": "a setting this build has added beyond the list, typed as its key"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "value",
              "label": "Value",
              "help": "The new value; hidden as you type when the setting holds a password or key",
              "kind": "secret",
              "required": true,
              "typed": {
                "tail": true
              }
            },
            {
              "id": "program",
              "label": "Program",
              "help": "Whose settings: filled by the terminal program asking; a caller with none chooses",
              "kind": "choice",
              "choices": [
                {
                  "value": "tui",
                  "label": "The terminal app"
                },
                {
                  "value": "agent",
                  "label": "The Agent"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "the program asking"
              },
              "typed": {
                "flag": "--program"
              },
              "showWhen": {
                "input": "key",
                "isNoneOf": [
                  "provider.reasoningEffort",
                  "provider.model",
                  "provider.harness",
                  "provider.harnesses",
                  "provider.optimizerMode",
                  "provider.optimizerPinnedModel",
                  "behavior.budgetAlertUsd",
                  "storage.codeIndexEnabled",
                  "storage.automaticProjectsFolder",
                  "storage.secretProviders.onePasswordCli",
                  "storage.secretProviders.bitwardenCli",
                  "storage.secretProviders.bitwardenAppDataDir",
                  "storage.secretProviders.bitwardenSessionEnv",
                  "storage.secretProviders.bwsCli",
                  "storage.secretProviders.bwsAccessTokenEnv",
                  "storage.secretProviders.bwsConfigFile",
                  "storage.secretProviders.bwsServerUrl",
                  "permissions.mode",
                  "sandbox.enabled",
                  "sandbox.mcpIsolation",
                  "automation.enabled",
                  "automation.maxConcurrentRuns",
                  "automation.runHistoryLimit",
                  "automation.defaultTimeoutMs",
                  "automation.catchUpWindowMinutes",
                  "automation.failureCooldownMs",
                  "automation.deleteAfterRun",
                  "checkin.enabled",
                  "checkin.cadence",
                  "checkin.deliveryChannel",
                  "checkin.quietHours",
                  "controlPlane.enabled",
                  "controlPlane.gateway",
                  "controlPlane.hostMode",
                  "controlPlane.host",
                  "controlPlane.port",
                  "controlPlane.publicBaseUrl",
                  "controlPlane.streamMode",
                  "controlPlane.trustProxy",
                  "controlPlane.openaiCompatible.enabled",
                  "controlPlane.openaiCompatible.pathPrefix",
                  "controlPlane.webui.serve",
                  "controlPlane.webui.bundleDir",
                  "controlPlane.cors.enabled",
                  "controlPlane.cors.allowedOrigins",
                  "controlPlane.tls.mode",
                  "controlPlane.tls.certFile",
                  "controlPlane.tls.keyFile",
                  "controlPlane.lanHttps.enabled",
                  "controlPlane.lanHttps.port",
                  "httpListener.hostMode",
                  "httpListener.host",
                  "httpListener.port",
                  "httpListener.trustProxy",
                  "httpListener.trustCloudflare",
                  "httpListener.tls.mode",
                  "httpListener.tls.certFile",
                  "httpListener.tls.keyFile",
                  "web.enabled",
                  "web.hostMode",
                  "web.host",
                  "web.port",
                  "web.publicBaseUrl",
                  "web.staticAssetsDir",
                  "secureAddress.certificate",
                  "secureAddress.domain",
                  "secureAddress.dnsProvider",
                  "secureAddress.acmeDirectory",
                  "secureAddress.certFile",
                  "secureAddress.keyFile",
                  "conversationGate.mode",
                  "conversationGate.proposalTtlMs",
                  "conversationGate.maxPendingProposals",
                  "hostedSessions.detachPolicy",
                  "hostedSessions.maxSessions",
                  "hostedSessions.maxMessagesPerSession",
                  "hostedSessions.terminatedRetentionMs",
                  "hostedSessions.attachmentTtlMs",
                  "hostedSessions.promoteInboundConversations",
                  "hostedSessions.routeConversationTurns",
                  "atRest.redactionEnabled",
                  "atRest.retentionMaxAgeDays",
                  "atRest.retentionMaxTotalMb",
                  "payments.enabled",
                  "payments.confirmEveryPurchase",
                  "payments.defaultCardId",
                  "payments.currency",
                  "payments.cvvHandling",
                  "payments.budget.dailyItem",
                  "payments.budget.dailyOverage",
                  "payments.budget.perPurchaseCeilingEnabled",
                  "payments.budget.perPurchaseCeiling",
                  "payments.budget.overageToleranceEnabled",
                  "payments.budget.overageToleranceDailyAllowance",
                  "payments.shipping.preferredTier",
                  "payments.billingAddress.name",
                  "payments.billingAddress.line1",
                  "payments.billingAddress.line2",
                  "payments.billingAddress.city",
                  "payments.billingAddress.region",
                  "payments.billingAddress.postalCode",
                  "payments.billingAddress.country",
                  "payments.shippingAddress.name",
                  "payments.shippingAddress.line1",
                  "payments.shippingAddress.line2",
                  "payments.shippingAddress.city",
                  "payments.shippingAddress.region",
                  "payments.shippingAddress.postalCode",
                  "payments.shippingAddress.country",
                  "payments.windows.vetoMinutes",
                  "payments.windows.approvalMinutes",
                  "payments.majorRetailersAdditional",
                  "payments.majorRetailersExcluded",
                  "payments.ebayMinSellerFeedbackCount",
                  "payments.ebayMinSellerPositivePercent",
                  "payments.notifyChannels",
                  "daemon.timezone",
                  "power.keepAwake",
                  "profile.enabled",
                  "profile.autonomousWrites",
                  "profile.discloseWrites",
                  "profile.injectOpenTier",
                  "profile.discloseClosedTierReads",
                  "profile.consumerFallback",
                  "profile.reloadThrottleMs",
                  "profile.path",
                  "profile.conversationalCapture",
                  "profile.ownerChannels",
                  "occasions.enabled",
                  "occasions.leadDays",
                  "occasions.activeHours",
                  "occasions.nudgeChannel",
                  "occasions.cadenceDays",
                  "occasions.awayAdjust",
                  "occasions.calendarMirror",
                  "occasions.suppressMirroredNudges",
                  "occasions.interviewQuestions",
                  "occasions.giftHistoryYears",
                  "occasions.sweepIntervalMinutes",
                  "voice.local.sttEngine",
                  "voice.local.sttBinary",
                  "voice.local.sttModelPath",
                  "voice.local.ttsEngine",
                  "voice.local.ttsBinary",
                  "voice.local.ttsModelPath",
                  "device.capabilities.mode",
                  "device.capabilities.allowAlwaysOffer",
                  "device.capabilities.requestTimeoutSeconds",
                  "device.location.precision",
                  "device.clipboard.readMode",
                  "device.capture.retentionHours",
                  "device.capture.maxArtifacts",
                  "device.capture.sweepIntervalMinutes",
                  "device.grants.expiryDays",
                  "device.grants.maxPerNode",
                  "device.grants.auditRetentionDays",
                  "device.nodes.maxPaired",
                  "push.vapidSubject",
                  "push.subscriptions.warnAbovePerPrincipal",
                  "push.subscriptions.failureThreshold",
                  "cluster.enabled",
                  "cluster.heartbeatSeconds",
                  "cluster.masterTimeoutSeconds",
                  "cluster.bootProbeSeconds",
                  "cluster.port",
                  "cluster.multicastGroup",
                  "cluster.secret",
                  "cluster.keyRotationHours",
                  "cluster.keyRotationGraceMinutes",
                  "cluster.beaconSeconds",
                  "cluster.rosterGossipSeconds",
                  "cluster.revocationRetentionMinutes",
                  "cluster.nodeName",
                  "surfaces.hostedInboxScreening",
                  "surfaces.slack.enabled",
                  "surfaces.slack.signingSecret",
                  "surfaces.slack.botToken",
                  "surfaces.slack.appToken",
                  "surfaces.slack.defaultChannel",
                  "surfaces.slack.workspaceId",
                  "surfaces.slack.inboxUserId",
                  "surfaces.slack.inboxTagging",
                  "surfaces.discord.enabled",
                  "surfaces.discord.publicKey",
                  "surfaces.discord.botToken",
                  "surfaces.discord.applicationId",
                  "surfaces.discord.inboxBotUserId",
                  "surfaces.discord.inboxChannelIds",
                  "surfaces.discord.inboxTagging",
                  "surfaces.discord.defaultChannelId",
                  "surfaces.discord.guildId",
                  "surfaces.ntfy.enabled",
                  "surfaces.ntfy.baseUrl",
                  "surfaces.ntfy.topic",
                  "surfaces.ntfy.chatTopic",
                  "surfaces.ntfy.agentTopic",
                  "surfaces.ntfy.remoteTopic",
                  "surfaces.ntfy.token",
                  "surfaces.ntfy.defaultPriority",
                  "surfaces.webhook.enabled",
                  "surfaces.webhook.defaultTarget",
                  "surfaces.webhook.timeoutMs",
                  "surfaces.webhook.secret",
                  "surfaces.homeassistant.enabled",
                  "surfaces.homeassistant.instanceUrl",
                  "surfaces.homeassistant.accessToken",
                  "surfaces.homeassistant.webhookSecret",
                  "surfaces.homeassistant.defaultConversationId",
                  "surfaces.homeassistant.deviceId",
                  "surfaces.homeassistant.deviceName",
                  "surfaces.homeassistant.eventType",
                  "surfaces.homeassistant.remoteSessionTtlMs",
                  "surfaces.telegram.enabled",
                  "surfaces.telegram.botToken",
                  "surfaces.telegram.webhookSecret",
                  "surfaces.telegram.defaultChatId",
                  "surfaces.telegram.botUsername",
                  "surfaces.telegram.discoveredBotTokenId",
                  "surfaces.telegram.mode",
                  "surfaces.googleChat.enabled",
                  "surfaces.googleChat.webhookUrl",
                  "surfaces.googleChat.verificationToken",
                  "surfaces.googleChat.appId",
                  "surfaces.googleChat.spaceId",
                  "surfaces.signal.enabled",
                  "surfaces.signal.bridgeUrl",
                  "surfaces.signal.account",
                  "surfaces.signal.token",
                  "surfaces.signal.defaultRecipient",
                  "surfaces.whatsapp.enabled",
                  "surfaces.whatsapp.provider",
                  "surfaces.whatsapp.bridgeUrl",
                  "surfaces.whatsapp.accessToken",
                  "surfaces.whatsapp.verifyToken",
                  "surfaces.whatsapp.signingSecret",
                  "surfaces.whatsapp.phoneNumberId",
                  "surfaces.whatsapp.businessAccountId",
                  "surfaces.whatsapp.defaultRecipient",
                  "surfaces.telephony.enabled",
                  "surfaces.telephony.provider",
                  "surfaces.telephony.mode",
                  "surfaces.telephony.bridgeUrl",
                  "surfaces.telephony.token",
                  "surfaces.telephony.accountSid",
                  "surfaces.telephony.authToken",
                  "surfaces.telephony.fromNumber",
                  "surfaces.telephony.defaultRecipient",
                  "surfaces.telephony.webhookSecret",
                  "surfaces.telephony.voiceLanguage",
                  "surfaces.imessage.enabled",
                  "surfaces.imessage.bridgeUrl",
                  "surfaces.imessage.account",
                  "surfaces.imessage.token",
                  "surfaces.imessage.defaultChatId",
                  "surfaces.msteams.enabled",
                  "surfaces.msteams.appId",
                  "surfaces.msteams.appPassword",
                  "surfaces.msteams.webhookSecret",
                  "surfaces.msteams.tenantId",
                  "surfaces.msteams.serviceUrl",
                  "surfaces.msteams.botId",
                  "surfaces.msteams.defaultConversationId",
                  "surfaces.msteams.defaultChannelId",
                  "surfaces.bluebubbles.enabled",
                  "surfaces.bluebubbles.serverUrl",
                  "surfaces.bluebubbles.password",
                  "surfaces.bluebubbles.account",
                  "surfaces.bluebubbles.defaultChatGuid",
                  "surfaces.mattermost.enabled",
                  "surfaces.mattermost.baseUrl",
                  "surfaces.mattermost.botToken",
                  "surfaces.mattermost.webhookSecret",
                  "surfaces.mattermost.teamId",
                  "surfaces.mattermost.defaultChannelId",
                  "surfaces.matrix.enabled",
                  "surfaces.matrix.homeserverUrl",
                  "surfaces.matrix.accessToken",
                  "surfaces.matrix.webhookSecret",
                  "surfaces.matrix.userId",
                  "surfaces.matrix.defaultRoomId",
                  "surfaces.email.host",
                  "surfaces.email.user",
                  "surfaces.email.from",
                  "surfaces.email.password",
                  "surfaces.email.inboxTagging",
                  "surfaces.email.imap.host",
                  "surfaces.email.imap.port",
                  "surfaces.email.imap.user",
                  "surfaces.email.imap.password",
                  "surfaces.email.imap.secure",
                  "surfaces.email.imap.mailbox",
                  "surfaces.email.imap.draftsMailbox",
                  "surfaces.email.smtp.host",
                  "surfaces.email.smtp.port",
                  "surfaces.email.smtp.password",
                  "surfaces.email.smtp.secure",
                  "surfaces.email.inbound.enabled",
                  "surfaces.email.inbound.accounts",
                  "surfaces.email.inbound.mailboxes",
                  "surfaces.email.inbound.source",
                  "surfaces.email.inbound.gmailPollSecondsExpecting",
                  "surfaces.email.inbound.gmailPollSecondsIdle",
                  "surfaces.email.inbound.mode",
                  "surfaces.email.inbound.pollIntervalSeconds",
                  "surfaces.email.inbound.idleReissueMinutes",
                  "surfaces.email.inbound.reconnect.maxBackoffSeconds",
                  "surfaces.email.inbound.notice.route",
                  "surfaces.email.inbound.notice.mode",
                  "surfaces.email.inbound.expectationWindowMinutes",
                  "surfaces.email.inbound.dedupTtlMinutes",
                  "surfaces.email.inbound.retentionDays",
                  "surfaces.email.inbound.maxRecords",
                  "surfaces.email.inbound.capabilityRecheckMinutes",
                  "surfaces.email.inbound.onInsufficientCapability",
                  "surfaces.calendar.caldavUrl",
                  "surfaces.calendar.caldavUser",
                  "surfaces.calendar.caldavPassword",
                  "surfaces.calendar.defaultCalendarId",
                  "surfaces.calendar.calendars",
                  "surfaces.slack.setupVersion",
                  "surfaces.discord.setupVersion",
                  "surfaces.ntfy.setupVersion",
                  "surfaces.webhook.setupVersion",
                  "surfaces.homeassistant.setupVersion",
                  "surfaces.telegram.setupVersion",
                  "surfaces.googleChat.setupVersion",
                  "surfaces.signal.setupVersion",
                  "surfaces.whatsapp.setupVersion",
                  "surfaces.telephony.setupVersion",
                  "surfaces.imessage.setupVersion",
                  "surfaces.msteams.setupVersion",
                  "surfaces.bluebubbles.setupVersion",
                  "surfaces.mattermost.setupVersion",
                  "surfaces.matrix.setupVersion",
                  "watchers.enabled",
                  "watchers.pollIntervalMs",
                  "watchers.heartbeatIntervalMs",
                  "watchers.ciPollIntervalMs",
                  "watchers.recoveryWindowMinutes",
                  "service.enabled",
                  "service.autostart",
                  "service.restartOnFailure",
                  "service.platform",
                  "service.serviceName",
                  "service.logPath",
                  "network.privateDeliveryHosts",
                  "relay.enabled",
                  "relay.url",
                  "relay.rendezvousId",
                  "relay.label",
                  "relay.requireStepUpForMutations",
                  "cloudflare.enabled",
                  "cloudflare.freeTierMode",
                  "cloudflare.accountId",
                  "cloudflare.aiGatewayId",
                  "cloudflare.apiTokenRef",
                  "cloudflare.zoneId",
                  "cloudflare.zoneName",
                  "cloudflare.workerName",
                  "cloudflare.workerSubdomain",
                  "cloudflare.workerHostname",
                  "cloudflare.workerBaseUrl",
                  "cloudflare.daemonBaseUrl",
                  "cloudflare.daemonHostname",
                  "cloudflare.workerTokenRef",
                  "cloudflare.workerClientTokenRef",
                  "cloudflare.workerCron",
                  "cloudflare.queueName",
                  "cloudflare.deadLetterQueueName",
                  "cloudflare.tunnelName",
                  "cloudflare.tunnelId",
                  "cloudflare.tunnelTokenRef",
                  "cloudflare.accessAppId",
                  "cloudflare.accessServiceTokenId",
                  "cloudflare.accessServiceTokenRef",
                  "cloudflare.kvNamespaceName",
                  "cloudflare.kvNamespaceId",
                  "cloudflare.durableObjectNamespaceName",
                  "cloudflare.durableObjectNamespaceId",
                  "cloudflare.r2BucketName",
                  "cloudflare.secretsStoreName",
                  "cloudflare.secretsStoreId",
                  "cloudflare.maxQueueOpsPerDay",
                  "watchers.triggers.enabled",
                  "watchers.triggers.backoffLadderMs",
                  "watchers.triggers.breakerStrikes",
                  "watchers.triggers.defaultCheckIntervalMs",
                  "watchers.triggers.probeTimeoutMs",
                  "watchers.triggers.maxConcurrentChecks",
                  "watchers.triggers.observationRingSize",
                  "watchers.triggers.runHistoryLimit",
                  "watchers.triggers.eventLogLimit",
                  "watchers.triggers.eventLogTtlHours",
                  "watchers.triggers.sweepIntervalMs",
                  "watchers.triggers.supervisionTickMs",
                  "watchers.triggers.streamQueueLimit",
                  "watchers.triggers.streamBatchLines",
                  "watchers.triggers.streamBatchIntervalMs",
                  "watchers.triggers.onExitMaxDurationMs",
                  "watchers.triggers.onExitStdin",
                  "watchers.triggers.outputTailBytes",
                  "update.auto",
                  "update.autoUpdateAtLaunch",
                  "danger.httpListener",
                  "judgment.volumeMonitor",
                  "judgment.policy",
                  "judgment.endpoint",
                  "judgment.keySource",
                  "judgment.keyName",
                  "judgment.model",
                  "judgment.backend",
                  "judgment.fallbacks",
                  "judgment.timeoutMs",
                  "judgment.setAside",
                  "judgment.noDecisionModel",
                  "integrations.routeBinding",
                  "integrations.deliveryTracking",
                  "integrations.delivery.maxRetries",
                  "integrations.delivery.initialDelayMs",
                  "integrations.delivery.maxDelayMs",
                  "integrations.delivery.maxDlqSize",
                  "integrations.delivery.sloEnforced",
                  "agents.harness",
                  "agents.modelPool",
                  "pricing.modelPrices",
                  "calendar.google.clientId",
                  "calendar.google.clientSecretRef",
                  "calendar.google.icsUrl",
                  "calendar.microsoft.clientId",
                  "calendar.microsoft.clientSecretRef",
                  "google.oauth.projectId",
                  "google.oauth.publishingStatus",
                  "provider.fallbackModels",
                  "cluster.peers",
                  "conversationGate.gatedSurfaces",
                  "notifications.webhookUrls",
                  "surfaces.email.imap.authservIds",
                  "worktree.setup.commands",
                  "worktree.setup.carryOverGlobs"
                ]
              }
            }
          ]
        },
        {
          "id": "reset",
          "capability": {
            "id": "settings.reset",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Put a setting back to its default",
          "word": "reset",
          "line": "/settings reset <setting> [--program <program>]",
          "sentence": "{key} goes back to its default {lasts}.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"settings.reset\"",
              "inputs.key": "key",
              "inputs.program": "program"
            }
          },
          "inputs": [
            {
              "id": "key",
              "label": "Setting",
              "help": "The setting, by its name",
              "kind": "choice",
              "choices": {
                "list": "settings",
                "allowOther": {
                  "reason": "a setting this build has added beyond the list, typed as its key"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "program",
              "label": "Program",
              "help": "Whose settings: filled by the terminal program asking; a caller with none chooses",
              "kind": "choice",
              "choices": [
                {
                  "value": "tui",
                  "label": "The terminal app"
                },
                {
                  "value": "agent",
                  "label": "The Agent"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "the program asking"
              },
              "typed": {
                "flag": "--program"
              },
              "showWhen": {
                "input": "key",
                "isNoneOf": [
                  "provider.reasoningEffort",
                  "provider.model",
                  "provider.harness",
                  "provider.harnesses",
                  "provider.optimizerMode",
                  "provider.optimizerPinnedModel",
                  "behavior.budgetAlertUsd",
                  "storage.codeIndexEnabled",
                  "storage.automaticProjectsFolder",
                  "storage.secretProviders.onePasswordCli",
                  "storage.secretProviders.bitwardenCli",
                  "storage.secretProviders.bitwardenAppDataDir",
                  "storage.secretProviders.bitwardenSessionEnv",
                  "storage.secretProviders.bwsCli",
                  "storage.secretProviders.bwsAccessTokenEnv",
                  "storage.secretProviders.bwsConfigFile",
                  "storage.secretProviders.bwsServerUrl",
                  "permissions.mode",
                  "sandbox.enabled",
                  "sandbox.mcpIsolation",
                  "automation.enabled",
                  "automation.maxConcurrentRuns",
                  "automation.runHistoryLimit",
                  "automation.defaultTimeoutMs",
                  "automation.catchUpWindowMinutes",
                  "automation.failureCooldownMs",
                  "automation.deleteAfterRun",
                  "checkin.enabled",
                  "checkin.cadence",
                  "checkin.deliveryChannel",
                  "checkin.quietHours",
                  "controlPlane.enabled",
                  "controlPlane.gateway",
                  "controlPlane.hostMode",
                  "controlPlane.host",
                  "controlPlane.port",
                  "controlPlane.publicBaseUrl",
                  "controlPlane.streamMode",
                  "controlPlane.trustProxy",
                  "controlPlane.openaiCompatible.enabled",
                  "controlPlane.openaiCompatible.pathPrefix",
                  "controlPlane.webui.serve",
                  "controlPlane.webui.bundleDir",
                  "controlPlane.cors.enabled",
                  "controlPlane.cors.allowedOrigins",
                  "controlPlane.tls.mode",
                  "controlPlane.tls.certFile",
                  "controlPlane.tls.keyFile",
                  "controlPlane.lanHttps.enabled",
                  "controlPlane.lanHttps.port",
                  "httpListener.hostMode",
                  "httpListener.host",
                  "httpListener.port",
                  "httpListener.trustProxy",
                  "httpListener.trustCloudflare",
                  "httpListener.tls.mode",
                  "httpListener.tls.certFile",
                  "httpListener.tls.keyFile",
                  "web.enabled",
                  "web.hostMode",
                  "web.host",
                  "web.port",
                  "web.publicBaseUrl",
                  "web.staticAssetsDir",
                  "secureAddress.certificate",
                  "secureAddress.domain",
                  "secureAddress.dnsProvider",
                  "secureAddress.acmeDirectory",
                  "secureAddress.certFile",
                  "secureAddress.keyFile",
                  "conversationGate.mode",
                  "conversationGate.proposalTtlMs",
                  "conversationGate.maxPendingProposals",
                  "hostedSessions.detachPolicy",
                  "hostedSessions.maxSessions",
                  "hostedSessions.maxMessagesPerSession",
                  "hostedSessions.terminatedRetentionMs",
                  "hostedSessions.attachmentTtlMs",
                  "hostedSessions.promoteInboundConversations",
                  "hostedSessions.routeConversationTurns",
                  "atRest.redactionEnabled",
                  "atRest.retentionMaxAgeDays",
                  "atRest.retentionMaxTotalMb",
                  "payments.enabled",
                  "payments.confirmEveryPurchase",
                  "payments.defaultCardId",
                  "payments.currency",
                  "payments.cvvHandling",
                  "payments.budget.dailyItem",
                  "payments.budget.dailyOverage",
                  "payments.budget.perPurchaseCeilingEnabled",
                  "payments.budget.perPurchaseCeiling",
                  "payments.budget.overageToleranceEnabled",
                  "payments.budget.overageToleranceDailyAllowance",
                  "payments.shipping.preferredTier",
                  "payments.billingAddress.name",
                  "payments.billingAddress.line1",
                  "payments.billingAddress.line2",
                  "payments.billingAddress.city",
                  "payments.billingAddress.region",
                  "payments.billingAddress.postalCode",
                  "payments.billingAddress.country",
                  "payments.shippingAddress.name",
                  "payments.shippingAddress.line1",
                  "payments.shippingAddress.line2",
                  "payments.shippingAddress.city",
                  "payments.shippingAddress.region",
                  "payments.shippingAddress.postalCode",
                  "payments.shippingAddress.country",
                  "payments.windows.vetoMinutes",
                  "payments.windows.approvalMinutes",
                  "payments.majorRetailersAdditional",
                  "payments.majorRetailersExcluded",
                  "payments.ebayMinSellerFeedbackCount",
                  "payments.ebayMinSellerPositivePercent",
                  "payments.notifyChannels",
                  "daemon.timezone",
                  "power.keepAwake",
                  "profile.enabled",
                  "profile.autonomousWrites",
                  "profile.discloseWrites",
                  "profile.injectOpenTier",
                  "profile.discloseClosedTierReads",
                  "profile.consumerFallback",
                  "profile.reloadThrottleMs",
                  "profile.path",
                  "profile.conversationalCapture",
                  "profile.ownerChannels",
                  "occasions.enabled",
                  "occasions.leadDays",
                  "occasions.activeHours",
                  "occasions.nudgeChannel",
                  "occasions.cadenceDays",
                  "occasions.awayAdjust",
                  "occasions.calendarMirror",
                  "occasions.suppressMirroredNudges",
                  "occasions.interviewQuestions",
                  "occasions.giftHistoryYears",
                  "occasions.sweepIntervalMinutes",
                  "voice.local.sttEngine",
                  "voice.local.sttBinary",
                  "voice.local.sttModelPath",
                  "voice.local.ttsEngine",
                  "voice.local.ttsBinary",
                  "voice.local.ttsModelPath",
                  "device.capabilities.mode",
                  "device.capabilities.allowAlwaysOffer",
                  "device.capabilities.requestTimeoutSeconds",
                  "device.location.precision",
                  "device.clipboard.readMode",
                  "device.capture.retentionHours",
                  "device.capture.maxArtifacts",
                  "device.capture.sweepIntervalMinutes",
                  "device.grants.expiryDays",
                  "device.grants.maxPerNode",
                  "device.grants.auditRetentionDays",
                  "device.nodes.maxPaired",
                  "push.vapidSubject",
                  "push.subscriptions.warnAbovePerPrincipal",
                  "push.subscriptions.failureThreshold",
                  "cluster.enabled",
                  "cluster.heartbeatSeconds",
                  "cluster.masterTimeoutSeconds",
                  "cluster.bootProbeSeconds",
                  "cluster.port",
                  "cluster.multicastGroup",
                  "cluster.secret",
                  "cluster.keyRotationHours",
                  "cluster.keyRotationGraceMinutes",
                  "cluster.beaconSeconds",
                  "cluster.rosterGossipSeconds",
                  "cluster.revocationRetentionMinutes",
                  "cluster.nodeName",
                  "surfaces.hostedInboxScreening",
                  "surfaces.slack.enabled",
                  "surfaces.slack.signingSecret",
                  "surfaces.slack.botToken",
                  "surfaces.slack.appToken",
                  "surfaces.slack.defaultChannel",
                  "surfaces.slack.workspaceId",
                  "surfaces.slack.inboxUserId",
                  "surfaces.slack.inboxTagging",
                  "surfaces.discord.enabled",
                  "surfaces.discord.publicKey",
                  "surfaces.discord.botToken",
                  "surfaces.discord.applicationId",
                  "surfaces.discord.inboxBotUserId",
                  "surfaces.discord.inboxChannelIds",
                  "surfaces.discord.inboxTagging",
                  "surfaces.discord.defaultChannelId",
                  "surfaces.discord.guildId",
                  "surfaces.ntfy.enabled",
                  "surfaces.ntfy.baseUrl",
                  "surfaces.ntfy.topic",
                  "surfaces.ntfy.chatTopic",
                  "surfaces.ntfy.agentTopic",
                  "surfaces.ntfy.remoteTopic",
                  "surfaces.ntfy.token",
                  "surfaces.ntfy.defaultPriority",
                  "surfaces.webhook.enabled",
                  "surfaces.webhook.defaultTarget",
                  "surfaces.webhook.timeoutMs",
                  "surfaces.webhook.secret",
                  "surfaces.homeassistant.enabled",
                  "surfaces.homeassistant.instanceUrl",
                  "surfaces.homeassistant.accessToken",
                  "surfaces.homeassistant.webhookSecret",
                  "surfaces.homeassistant.defaultConversationId",
                  "surfaces.homeassistant.deviceId",
                  "surfaces.homeassistant.deviceName",
                  "surfaces.homeassistant.eventType",
                  "surfaces.homeassistant.remoteSessionTtlMs",
                  "surfaces.telegram.enabled",
                  "surfaces.telegram.botToken",
                  "surfaces.telegram.webhookSecret",
                  "surfaces.telegram.defaultChatId",
                  "surfaces.telegram.botUsername",
                  "surfaces.telegram.discoveredBotTokenId",
                  "surfaces.telegram.mode",
                  "surfaces.googleChat.enabled",
                  "surfaces.googleChat.webhookUrl",
                  "surfaces.googleChat.verificationToken",
                  "surfaces.googleChat.appId",
                  "surfaces.googleChat.spaceId",
                  "surfaces.signal.enabled",
                  "surfaces.signal.bridgeUrl",
                  "surfaces.signal.account",
                  "surfaces.signal.token",
                  "surfaces.signal.defaultRecipient",
                  "surfaces.whatsapp.enabled",
                  "surfaces.whatsapp.provider",
                  "surfaces.whatsapp.bridgeUrl",
                  "surfaces.whatsapp.accessToken",
                  "surfaces.whatsapp.verifyToken",
                  "surfaces.whatsapp.signingSecret",
                  "surfaces.whatsapp.phoneNumberId",
                  "surfaces.whatsapp.businessAccountId",
                  "surfaces.whatsapp.defaultRecipient",
                  "surfaces.telephony.enabled",
                  "surfaces.telephony.provider",
                  "surfaces.telephony.mode",
                  "surfaces.telephony.bridgeUrl",
                  "surfaces.telephony.token",
                  "surfaces.telephony.accountSid",
                  "surfaces.telephony.authToken",
                  "surfaces.telephony.fromNumber",
                  "surfaces.telephony.defaultRecipient",
                  "surfaces.telephony.webhookSecret",
                  "surfaces.telephony.voiceLanguage",
                  "surfaces.imessage.enabled",
                  "surfaces.imessage.bridgeUrl",
                  "surfaces.imessage.account",
                  "surfaces.imessage.token",
                  "surfaces.imessage.defaultChatId",
                  "surfaces.msteams.enabled",
                  "surfaces.msteams.appId",
                  "surfaces.msteams.appPassword",
                  "surfaces.msteams.webhookSecret",
                  "surfaces.msteams.tenantId",
                  "surfaces.msteams.serviceUrl",
                  "surfaces.msteams.botId",
                  "surfaces.msteams.defaultConversationId",
                  "surfaces.msteams.defaultChannelId",
                  "surfaces.bluebubbles.enabled",
                  "surfaces.bluebubbles.serverUrl",
                  "surfaces.bluebubbles.password",
                  "surfaces.bluebubbles.account",
                  "surfaces.bluebubbles.defaultChatGuid",
                  "surfaces.mattermost.enabled",
                  "surfaces.mattermost.baseUrl",
                  "surfaces.mattermost.botToken",
                  "surfaces.mattermost.webhookSecret",
                  "surfaces.mattermost.teamId",
                  "surfaces.mattermost.defaultChannelId",
                  "surfaces.matrix.enabled",
                  "surfaces.matrix.homeserverUrl",
                  "surfaces.matrix.accessToken",
                  "surfaces.matrix.webhookSecret",
                  "surfaces.matrix.userId",
                  "surfaces.matrix.defaultRoomId",
                  "surfaces.email.host",
                  "surfaces.email.user",
                  "surfaces.email.from",
                  "surfaces.email.password",
                  "surfaces.email.inboxTagging",
                  "surfaces.email.imap.host",
                  "surfaces.email.imap.port",
                  "surfaces.email.imap.user",
                  "surfaces.email.imap.password",
                  "surfaces.email.imap.secure",
                  "surfaces.email.imap.mailbox",
                  "surfaces.email.imap.draftsMailbox",
                  "surfaces.email.smtp.host",
                  "surfaces.email.smtp.port",
                  "surfaces.email.smtp.password",
                  "surfaces.email.smtp.secure",
                  "surfaces.email.inbound.enabled",
                  "surfaces.email.inbound.accounts",
                  "surfaces.email.inbound.mailboxes",
                  "surfaces.email.inbound.source",
                  "surfaces.email.inbound.gmailPollSecondsExpecting",
                  "surfaces.email.inbound.gmailPollSecondsIdle",
                  "surfaces.email.inbound.mode",
                  "surfaces.email.inbound.pollIntervalSeconds",
                  "surfaces.email.inbound.idleReissueMinutes",
                  "surfaces.email.inbound.reconnect.maxBackoffSeconds",
                  "surfaces.email.inbound.notice.route",
                  "surfaces.email.inbound.notice.mode",
                  "surfaces.email.inbound.expectationWindowMinutes",
                  "surfaces.email.inbound.dedupTtlMinutes",
                  "surfaces.email.inbound.retentionDays",
                  "surfaces.email.inbound.maxRecords",
                  "surfaces.email.inbound.capabilityRecheckMinutes",
                  "surfaces.email.inbound.onInsufficientCapability",
                  "surfaces.calendar.caldavUrl",
                  "surfaces.calendar.caldavUser",
                  "surfaces.calendar.caldavPassword",
                  "surfaces.calendar.defaultCalendarId",
                  "surfaces.calendar.calendars",
                  "surfaces.slack.setupVersion",
                  "surfaces.discord.setupVersion",
                  "surfaces.ntfy.setupVersion",
                  "surfaces.webhook.setupVersion",
                  "surfaces.homeassistant.setupVersion",
                  "surfaces.telegram.setupVersion",
                  "surfaces.googleChat.setupVersion",
                  "surfaces.signal.setupVersion",
                  "surfaces.whatsapp.setupVersion",
                  "surfaces.telephony.setupVersion",
                  "surfaces.imessage.setupVersion",
                  "surfaces.msteams.setupVersion",
                  "surfaces.bluebubbles.setupVersion",
                  "surfaces.mattermost.setupVersion",
                  "surfaces.matrix.setupVersion",
                  "watchers.enabled",
                  "watchers.pollIntervalMs",
                  "watchers.heartbeatIntervalMs",
                  "watchers.ciPollIntervalMs",
                  "watchers.recoveryWindowMinutes",
                  "service.enabled",
                  "service.autostart",
                  "service.restartOnFailure",
                  "service.platform",
                  "service.serviceName",
                  "service.logPath",
                  "network.privateDeliveryHosts",
                  "relay.enabled",
                  "relay.url",
                  "relay.rendezvousId",
                  "relay.label",
                  "relay.requireStepUpForMutations",
                  "cloudflare.enabled",
                  "cloudflare.freeTierMode",
                  "cloudflare.accountId",
                  "cloudflare.aiGatewayId",
                  "cloudflare.apiTokenRef",
                  "cloudflare.zoneId",
                  "cloudflare.zoneName",
                  "cloudflare.workerName",
                  "cloudflare.workerSubdomain",
                  "cloudflare.workerHostname",
                  "cloudflare.workerBaseUrl",
                  "cloudflare.daemonBaseUrl",
                  "cloudflare.daemonHostname",
                  "cloudflare.workerTokenRef",
                  "cloudflare.workerClientTokenRef",
                  "cloudflare.workerCron",
                  "cloudflare.queueName",
                  "cloudflare.deadLetterQueueName",
                  "cloudflare.tunnelName",
                  "cloudflare.tunnelId",
                  "cloudflare.tunnelTokenRef",
                  "cloudflare.accessAppId",
                  "cloudflare.accessServiceTokenId",
                  "cloudflare.accessServiceTokenRef",
                  "cloudflare.kvNamespaceName",
                  "cloudflare.kvNamespaceId",
                  "cloudflare.durableObjectNamespaceName",
                  "cloudflare.durableObjectNamespaceId",
                  "cloudflare.r2BucketName",
                  "cloudflare.secretsStoreName",
                  "cloudflare.secretsStoreId",
                  "cloudflare.maxQueueOpsPerDay",
                  "watchers.triggers.enabled",
                  "watchers.triggers.backoffLadderMs",
                  "watchers.triggers.breakerStrikes",
                  "watchers.triggers.defaultCheckIntervalMs",
                  "watchers.triggers.probeTimeoutMs",
                  "watchers.triggers.maxConcurrentChecks",
                  "watchers.triggers.observationRingSize",
                  "watchers.triggers.runHistoryLimit",
                  "watchers.triggers.eventLogLimit",
                  "watchers.triggers.eventLogTtlHours",
                  "watchers.triggers.sweepIntervalMs",
                  "watchers.triggers.supervisionTickMs",
                  "watchers.triggers.streamQueueLimit",
                  "watchers.triggers.streamBatchLines",
                  "watchers.triggers.streamBatchIntervalMs",
                  "watchers.triggers.onExitMaxDurationMs",
                  "watchers.triggers.onExitStdin",
                  "watchers.triggers.outputTailBytes",
                  "update.auto",
                  "update.autoUpdateAtLaunch",
                  "danger.httpListener",
                  "judgment.volumeMonitor",
                  "judgment.policy",
                  "judgment.endpoint",
                  "judgment.keySource",
                  "judgment.keyName",
                  "judgment.model",
                  "judgment.backend",
                  "judgment.fallbacks",
                  "judgment.timeoutMs",
                  "judgment.setAside",
                  "judgment.noDecisionModel",
                  "integrations.routeBinding",
                  "integrations.deliveryTracking",
                  "integrations.delivery.maxRetries",
                  "integrations.delivery.initialDelayMs",
                  "integrations.delivery.maxDelayMs",
                  "integrations.delivery.maxDlqSize",
                  "integrations.delivery.sloEnforced",
                  "agents.harness",
                  "agents.modelPool",
                  "pricing.modelPrices",
                  "calendar.google.clientId",
                  "calendar.google.clientSecretRef",
                  "calendar.google.icsUrl",
                  "calendar.microsoft.clientId",
                  "calendar.microsoft.clientSecretRef",
                  "google.oauth.projectId",
                  "google.oauth.publishingStatus",
                  "provider.fallbackModels",
                  "cluster.peers",
                  "conversationGate.gatedSurfaces",
                  "notifications.webhookUrls",
                  "surfaces.email.imap.authservIds",
                  "worktree.setup.commands",
                  "worktree.setup.carryOverGlobs"
                ]
              }
            }
          ]
        }
      ]
    },
    {
      "name": "status",
      "title": "Status",
      "summary": "See this session at a glance: model, context window and what is in force",
      "group": "Health",
      "actions": [
        {
          "id": "status",
          "capability": {
            "id": "system.status",
            "group": "system",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See this session at a glance",
          "word": "",
          "line": "/status",
          "sentence": "Shows the model in use, its context window and where it came from, and the session's other states.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It reports the terminal program you are using."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "tree",
      "title": "Conversation tree",
      "summary": "Inspect, branch, and label nodes in the conversation DAG.",
      "group": "Sessions",
      "report": "tree.show",
      "actions": [
        {
          "id": "tree.show",
          "label": "Show the conversation tree",
          "word": "show",
          "line": "/tree show",
          "sentence": "Show every branch and entry in this conversation tree.",
          "done": "Showed the conversation tree.",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": []
        },
        {
          "id": "tree.goto",
          "label": "Navigate to a tree node",
          "word": "goto",
          "line": "/tree goto <tree node> [--summarize <summarize abandoned branch>]",
          "sentence": "Move the active conversation leaf to {node} {lasts}.",
          "done": "Moved the active conversation leaf to {node} {lasts}.",
          "touches": "this-machine",
          "lasts": "session",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": [
            {
              "id": "node",
              "label": "Tree node",
              "help": "The conversation tree node to move the active branch leaf to.",
              "kind": "choice",
              "choices": {
                "list": "sessions.tree-nodes"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "summarize",
              "label": "Summarize abandoned branch",
              "help": "Whether to attach a summary of the left branch onto the new branch.",
              "kind": "choice",
              "choices": [
                {
                  "value": "yes",
                  "label": "Yes, attach a summary of the left branch"
                },
                {
                  "value": "no",
                  "label": "No summary"
                }
              ],
              "required": {
                "default": "no",
                "defaultMeans": "switch without summarizing the abandoned branch"
              },
              "typed": {
                "flag": "--summarize"
              }
            }
          ]
        },
        {
          "id": "tree.label",
          "label": "Label a tree node",
          "word": "label",
          "line": "/tree label <tree node> <label text...>",
          "sentence": "Attach durable label \"{label}\" to {node} {lasts}.",
          "done": "Labeled {node} as \"{label}\" {lasts}.",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": [
            {
              "id": "node",
              "label": "Tree node",
              "help": "The conversation tree node to attach a durable label to.",
              "kind": "choice",
              "choices": {
                "list": "sessions.tree-nodes"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "label",
              "label": "Label text",
              "help": "The durable label to record on the tree node.",
              "kind": "text",
              "freeTextReason": "A durable label is named by the person.",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "tree.labels",
          "label": "List durable tree labels",
          "word": "labels",
          "line": "/tree labels",
          "sentence": "List every durable label recorded in this conversation tree.",
          "done": "Listed the conversation tree labels.",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The conversation is the terminal program's own."
          },
          "inputs": []
        }
      ]
    },
    {
      "name": "undo",
      "title": "Undo",
      "summary": "Take back the last turn, file change or /checkpoint rewind",
      "group": "Conversation",
      "actions": [
        {
          "id": "undo",
          "capability": {
            "id": "conversation.undo",
            "group": "conversation",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Undo the last step",
          "word": "",
          "line": "/undo [<what>]",
          "sentence": "The last step of the kind chosen is taken back; /redo brings it back.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It is the terminal program's open conversation."
          },
          "inputs": [
            {
              "id": "what",
              "label": "What",
              "help": "What to take back",
              "kind": "choice",
              "choices": [
                {
                  "value": "turn",
                  "label": "The last turn",
                  "help": "Your last message and its answer"
                },
                {
                  "value": "file",
                  "label": "The last file change",
                  "help": "Every file the last write or edit changed goes back"
                },
                {
                  "value": "set-aside",
                  "label": "Set aside a blocked file change",
                  "help": "A later change blocks it; set it aside without changing a file"
                },
                {
                  "value": "rewind",
                  "label": "The last rewind",
                  "help": "The conversation and files go back to before the last /checkpoint rewind"
                }
              ],
              "required": {
                "default": "turn",
                "defaultMeans": "the last turn"
              },
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "update",
      "title": "Updates",
      "summary": "See whether a newer release is out, install it, or go back to the version before",
      "group": "Product",
      "report": "check",
      "actions": [
        {
          "id": "check",
          "capability": {
            "id": "update.check",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See whether a newer release is out",
          "word": "check",
          "line": "/update check",
          "sentence": "Asks the release page for the newest release and compares it with the one installed here.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.check\""
            }
          },
          "inputs": []
        },
        {
          "id": "apply",
          "capability": {
            "id": "update.apply",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Install the newer release",
          "word": "apply",
          "line": "/update apply",
          "sentence": "The newest release is downloaded, checked and installed for every GoodVibes program here, until you change it; the version replaced is kept for going back.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "ownerOnly": {
            "reason": "it replaces the programs you are running",
            "instead": "Say that a newer release is out; the owner installs it."
          },
          "undoneBy": "rollback",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.apply\""
            }
          },
          "inputs": []
        },
        {
          "id": "rollback",
          "capability": {
            "id": "update.rollback",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Go back to the previous version",
          "word": "rollback",
          "line": "/update rollback",
          "sentence": "The version kept by the last update is put back for every GoodVibes program here, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "ownerOnly": {
            "reason": "it replaces the programs you are running",
            "instead": "Say that a newer release is out; the owner installs it."
          },
          "undoneBy": "apply",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.rollback\""
            }
          },
          "inputs": []
        },
        {
          "id": "daemon",
          "capability": {
            "id": "update.daemon",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See the daemon's updates",
          "word": "daemon",
          "line": "/update daemon [--check]",
          "sentence": "Shows whether the daemon keeps itself up to date, a release it found or is installing, and failing checks; with Check now, it looks for a newer release first.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.daemon\"",
              "inputs.now": "now"
            }
          },
          "inputs": [
            {
              "id": "now",
              "label": "Check now",
              "help": "Look for a newer release of the daemon now, or only say what it knows",
              "kind": "choice",
              "choices": [
                {
                  "value": "no",
                  "label": "Only say what it knows"
                },
                {
                  "value": "yes",
                  "label": "Check for a newer release now"
                }
              ],
              "required": {
                "default": "no",
                "defaultMeans": "only say what it knows"
              },
              "typed": {
                "flag": "--check",
                "switchOn": "yes"
              }
            }
          ]
        },
        {
          "id": "review",
          "capability": {
            "id": "update.review",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See this install",
          "word": "review",
          "line": "/update review",
          "sentence": "Shows the version installed, the newest release, how it was installed, whether a previous version is kept and what an update keeps.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.review\""
            }
          },
          "inputs": []
        },
        {
          "id": "save-review",
          "capability": {
            "id": "update.save-review",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Save this install's update state to a file",
          "word": "save-review",
          "line": "/update save-review <file> [--replace]",
          "sentence": "What \"See this install\" shows will be written to {path}, until you change it; it is a record, not an update.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.save-review\"",
              "inputs.path": "path",
              "inputs.replace": "replace"
            }
          },
          "inputs": [
            {
              "id": "path",
              "label": "File",
              "help": "Where to write it; it holds no secret",
              "kind": "path",
              "freeTextReason": "a file path",
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "replace",
              "label": "If the file exists",
              "help": "Keep it, or write over it",
              "kind": "choice",
              "choices": [
                {
                  "value": "no",
                  "label": "Keep it and stop"
                },
                {
                  "value": "yes",
                  "label": "Write over it",
                  "help": "What the file holds now is lost.",
                  "risk": "cannot-be-undone",
                  "riskDone": "Whatever was there before, if anything, is gone and cannot be brought back."
                }
              ],
              "required": {
                "default": "no",
                "defaultMeans": "keep it and stop"
              },
              "typed": {
                "flag": "--replace",
                "switchOn": "yes"
              }
            }
          ]
        },
        {
          "id": "read-review",
          "capability": {
            "id": "update.read-review",
            "group": "system",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Read a saved update state",
          "word": "read-review",
          "line": "/update read-review <file>",
          "sentence": "Reads the update state saved in {path} and shows what it recorded.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"update.read-review\"",
              "inputs.path": "path"
            }
          },
          "inputs": [
            {
              "id": "path",
              "label": "File",
              "help": "An update state saved earlier",
              "kind": "path",
              "freeTextReason": "a file path",
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        }
      ]
    },
    {
      "name": "work",
      "title": "Work",
      "summary": "Your work: ask for it, start, check, stop or resume it, answer what it asks, run a failed step again or go on without it, its spending limit, and the project's checklist",
      "group": "Agents and work",
      "actions": [
        {
          "id": "list",
          "capability": {
            "id": "work.list",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "See your work",
          "word": "list",
          "line": "/work list",
          "sentence": "Shows what work is going on right now and every piece of work before it: where each stands (not started, its plan waiting for you, running, needs you, stopped at a failed step, done, failed, stopped), its plan and its results.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.list\""
            }
          },
          "inputs": []
        },
        {
          "id": "start",
          "capability": {
            "id": "work.start",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Start a piece of work",
          "word": "start",
          "line": "/work start <work>",
          "sentence": "{work} starts (kick off the job you asked for): its plan is written and its steps run on the daemon until it is done or you stop it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "undoneBy": "cancel",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.start\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "status",
          "capability": {
            "id": "work.status",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Check on a piece of work",
          "word": "status",
          "line": "/work status <work>",
          "sentence": "Shows how far along {work} is (the job you asked for): whether it runs, how many of its steps are done and how many of its results are met.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.status\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "cancel",
          "capability": {
            "id": "work.cancel",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Stop a piece of work",
          "word": "cancel",
          "line": "/work cancel <work>",
          "sentence": "Stop the job {work}, for one going the wrong way: it is called off and the steps running are cancelled.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.cancel\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "resume",
          "capability": {
            "id": "work.resume",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Go on with a piece of work after a stop",
          "word": "resume",
          "line": "/work resume <work>",
          "sentence": "Carry on with the job {work} that stopped halfway: it goes on from where it stopped; a finished one has its results checked and kept.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.resume\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "answer",
          "capability": {
            "id": "work.answer",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Answer a question a piece of work asks",
          "word": "answer",
          "line": "/work answer <work> <question> <answer...>",
          "sentence": "Your answer \"{answer}\" to the question {work} asks you ({question}); the work goes on from there.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.answer\"",
              "inputs.work": "work",
              "inputs.question": "question",
              "inputs.answer": "answer"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "question",
              "label": "Question",
              "help": "The questions it is waiting on",
              "kind": "choice",
              "choices": {
                "list": "work.questions",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "answer",
              "label": "Answer",
              "help": "Choose its answer, or answer in your own words",
              "kind": "choice",
              "choices": {
                "list": "work.answers",
                "dependsOn": "question",
                "allowOther": {
                  "reason": "your own words"
                }
              },
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "retry",
          "capability": {
            "id": "work.retry",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Run a failed step again",
          "word": "retry",
          "line": "/work retry <work> <step>",
          "sentence": "Step {step} of {work} failed and runs again now with a fresh agent; the steps waiting on it run once it is done.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.retry\"",
              "inputs.work": "work",
              "inputs.step": "step"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "step",
              "label": "Step",
              "help": "The step the work stopped at when it failed",
              "kind": "choice",
              "choices": {
                "list": "work.failed-steps",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "go-on-without",
          "capability": {
            "id": "work.go-on-without",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Go on without a failed step",
          "word": "go-on-without",
          "line": "/work go-on-without <work> <step>",
          "sentence": "Step {step} of {work} failed; the work goes on without it and its result, where no step still to run needs that result. Its results are checked as usual.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.go-on-without\"",
              "inputs.work": "work",
              "inputs.step": "step"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "step",
              "label": "Step",
              "help": "The step the work stopped at when it failed",
              "kind": "choice",
              "choices": {
                "list": "work.failed-steps",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "budget",
          "capability": {
            "id": "work.budget",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Change what a piece of work may spend",
          "word": "budget",
          "line": "/work budget <work> <most it may spend>",
          "sentence": "Let the work {work} spend up to {dollars} US dollars in all on its model calls, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "spends-money",
          "riskWords": "spends money",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.budget\"",
              "inputs.work": "work",
              "inputs.dollars": "dollars"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "dollars",
              "label": "Most it may spend",
              "help": "In US dollars, for the whole piece of work",
              "kind": "money",
              "freeTextReason": "an amount",
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "plan-redo",
          "capability": {
            "id": "work.plan-redo",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Write a plan again",
          "word": "plan-redo",
          "line": "/work plan-redo <work>",
          "sentence": "The plan of {work} is written again from what you asked for; it waits for you again.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.plan-redo\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "step-edit",
          "capability": {
            "id": "work.step-edit",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Change a step of a plan",
          "word": "step-edit",
          "line": "/work step-edit <work> <step> <what the step does...>",
          "sentence": "Step {step} of {work}'s plan will do \"{brief}\"; the plan waits for you again.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.step-edit\"",
              "inputs.work": "work",
              "inputs.step": "step",
              "inputs.brief": "brief"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "step",
              "label": "Step",
              "help": "The steps of its plan",
              "kind": "choice",
              "choices": {
                "list": "work.steps",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "brief",
              "label": "What the step does",
              "help": "The step's new brief",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "step-drop",
          "capability": {
            "id": "work.step-drop",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Take a step out of a plan",
          "word": "step-drop",
          "line": "/work step-drop <work> <step>",
          "sentence": "Step {step} is taken out of {work}'s plan; the plan waits for you again.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.step-drop\"",
              "inputs.work": "work",
              "inputs.step": "step"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "step",
              "label": "Step",
              "help": "The steps of its plan",
              "kind": "choice",
              "choices": {
                "list": "work.steps",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "step-move",
          "capability": {
            "id": "work.step-move",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Move a step of a plan",
          "word": "step-move",
          "line": "/work step-move <work> <step> [--to <new place>]",
          "sentence": "Step {step} of {work}'s plan moves to place {position}; the plan waits for you again.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.step-move\"",
              "inputs.work": "work",
              "inputs.step": "step",
              "inputs.position": "position"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "step",
              "label": "Step",
              "help": "The steps of its plan",
              "kind": "choice",
              "choices": {
                "list": "work.steps",
                "dependsOn": "work"
              },
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "position",
              "label": "New place",
              "help": "Its place in the plan, counting from 1",
              "kind": "number",
              "freeTextReason": "a position number",
              "required": true,
              "typed": {
                "flag": "--to"
              }
            }
          ]
        },
        {
          "id": "approve",
          "capability": {
            "id": "work.approve",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Approve a plan and start the work",
          "word": "approve",
          "line": "/work approve <work>",
          "sentence": "The plan of {work} is approved and the work starts with exactly its steps.",
          "done": "",
          "touches": "this-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "ownerOnly": {
            "reason": "approving a plan starts the work as yours",
            "instead": "the owner approves it in Work, or answers yes when it is put to them"
          },
          "undoneBy": "cancel",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.approve\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "plan-discard",
          "capability": {
            "id": "work.plan-discard",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Throw a plan away",
          "word": "plan-discard",
          "line": "/work plan-discard <work>",
          "sentence": "The waiting plan of {work} is thrown away; the work stays, not started.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.plan-discard\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "branch-merge",
          "capability": {
            "id": "work.branch-merge",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Merge a work's kept branch in",
          "word": "branch-merge",
          "line": "/work branch-merge <work>",
          "sentence": "The changes {work} kept on its own branch are merged into the project's branch; that branch and the work's folder are then removed.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.branch-merge\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "branch-discard",
          "capability": {
            "id": "work.branch-discard",
            "group": "work",
            "home": "daemon",
            "repeat": "safe"
          },
          "label": "Discard a work's kept branch",
          "button": "Discard it",
          "word": "branch-discard",
          "line": "/work branch-discard <work>",
          "sentence": "Every change {work} kept on its own branch is thrown away, with the work's own folder, and the other side of a conflict it kept on a branch of its own.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.branch-discard\"",
              "inputs.work": "work"
            }
          },
          "inputs": [
            {
              "id": "work",
              "label": "Work",
              "help": "Your work, by what you asked for",
              "kind": "choice",
              "choices": {
                "list": "work.items"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "propose",
          "capability": {
            "id": "work.propose",
            "group": "work",
            "home": "daemon",
            "repeat": "unsafe"
          },
          "label": "Propose a piece of work with its plan",
          "word": "propose",
          "line": "/work propose [--done-when <done when>] [--steps <plan>] <what you want done...>",
          "sentence": "Proposes the work \"{goal}\" (done when: {criteria}; plan: {steps}) for you to approve: it waits in Work, where you can change, move, take out or rewrite a step, approve it (that starts the work) or throw it away. Nothing runs until you approve.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "method": "capabilities.run",
            "fields": {
              "id": "=\"work.propose\"",
              "inputs.goal": "goal",
              "inputs.criteria": "criteria",
              "inputs.steps": "steps"
            }
          },
          "inputs": [
            {
              "id": "goal",
              "label": "What you want done",
              "help": "The work, in a sentence or two",
              "kind": "long-text",
              "freeTextReason": "your own words for the work",
              "required": true,
              "typed": {
                "tail": true
              }
            },
            {
              "id": "criteria",
              "label": "Done when",
              "help": "The results that mean it is done, one per line (1 to 100)",
              "kind": "long-text",
              "freeTextReason": "what done means",
              "required": true,
              "typed": {
                "flag": "--done-when"
              }
            },
            {
              "id": "steps",
              "label": "Plan",
              "help": "Its steps, one per line, in order: \"Title: what it does\", ending \"(after 1, 2)\" for the steps it waits on",
              "kind": "long-text",
              "freeTextReason": "the steps of the plan",
              "required": true,
              "typed": {
                "flag": "--steps"
              }
            }
          ]
        },
        {
          "id": "request",
          "capability": {
            "id": "work.request",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Ask for work in your own words",
          "word": "request",
          "line": "/work request <what you want done...>",
          "sentence": "\"{goal}\" is sent to the daemon, which answers it or makes it a piece of work.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": [
            {
              "id": "goal",
              "label": "What you want done",
              "help": "In your own words, as you would ask in the chat",
              "kind": "long-text",
              "freeTextReason": "your own words for the work",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "new",
          "capability": {
            "id": "work.new",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Ask for new work, and say what done means",
          "word": "new",
          "line": "/work new [--done-when <done when>] [--file <from a file>] [<what you want done...>]",
          "sentence": "New work is sent to the daemon: what you want done and the results that mean it is done, written here or read from a file. A copy is kept here until the daemon answers.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": [
            {
              "id": "goal",
              "label": "What you want done",
              "help": "In your own words (leave it empty when the work comes from a file)",
              "kind": "long-text",
              "freeTextReason": "your own words for the work",
              "required": {
                "default": "",
                "defaultMeans": "given by the file"
              },
              "typed": {
                "tail": true
              }
            },
            {
              "id": "criteria",
              "label": "Done when",
              "help": "The results that mean it is done, one per line (1 to 100; empty when the work comes from a file)",
              "kind": "long-text",
              "freeTextReason": "what done means",
              "required": {
                "default": "",
                "defaultMeans": "given by the file"
              },
              "typed": {
                "flag": "--done-when"
              }
            },
            {
              "id": "file",
              "label": "From a file",
              "help": "A JSON file on this computer with \"goal\" and \"criteria\", in place of the two above",
              "kind": "path",
              "freeTextReason": "a file on this computer",
              "required": {
                "default": "",
                "defaultMeans": "none: written here"
              },
              "typed": {
                "flag": "--file"
              }
            }
          ]
        },
        {
          "id": "submission",
          "capability": {
            "id": "work.submission",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Check work you asked for that has no answer",
          "word": "submission",
          "line": "/work submission",
          "sentence": "Asks the daemon whether the work you asked for from this folder reached it, while that request has no answer yet.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "submission-retry",
          "capability": {
            "id": "work.submission-retry",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Send work you asked for again",
          "word": "submission-retry",
          "line": "/work submission-retry",
          "sentence": "The work you asked for that has no answer is sent to the daemon again, exactly as before; the daemon keeps it once.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "submission-discard",
          "capability": {
            "id": "work.submission-discard",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Drop work you asked for that has no answer",
          "button": "Drop it",
          "word": "submission-discard",
          "line": "/work submission-discard",
          "sentence": "The work you asked for that the daemon has no record of is dropped here, so you can ask again.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "intake",
          "capability": {
            "id": "work.intake",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Check a message that has no answer",
          "word": "intake",
          "line": "/work intake",
          "sentence": "Asks the daemon what became of the message you typed that has no answer yet.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "intake-retry",
          "capability": {
            "id": "work.intake-retry",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Try a message again",
          "word": "intake-retry",
          "line": "/work intake-retry",
          "sentence": "The message you typed that has no answer is sent to the daemon again; the daemon takes it once.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "intake-resume",
          "capability": {
            "id": "work.intake-resume",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Go on with a message",
          "word": "intake-resume",
          "line": "/work intake-resume",
          "sentence": "The message the daemon was taking when it was interrupted goes on to its answer.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "intake-cancel",
          "capability": {
            "id": "work.intake-cancel",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Drop a message that has no answer",
          "button": "Drop it",
          "word": "intake-cancel",
          "line": "/work intake-cancel",
          "sentence": "The message you typed that has no answer is dropped and nothing starts from it.",
          "done": "",
          "touches": "another-machine",
          "lasts": "not-a-change",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers."
          },
          "inputs": []
        },
        {
          "id": "checklist",
          "capability": {
            "id": "work.checklist",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See the checklist",
          "word": "checklist",
          "line": "/work checklist",
          "sentence": "Shows every item on this project's checklist (the things to do the model and you keep) with where each stands.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": []
        },
        {
          "id": "checklist-markdown",
          "capability": {
            "id": "work.checklist-markdown",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See the checklist as Markdown",
          "word": "checklist-markdown",
          "line": "/work checklist-markdown",
          "sentence": "Shows this project's checklist as a Markdown checklist.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": []
        },
        {
          "id": "checklist-export",
          "capability": {
            "id": "work.checklist-export",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Save the checklist as a Markdown file",
          "word": "checklist-export",
          "line": "/work checklist-export",
          "sentence": "Writes this project's checklist as a Markdown file in your GoodVibes folder and says where.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": []
        },
        {
          "id": "checklist-add",
          "capability": {
            "id": "work.checklist-add",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Put an item on the checklist",
          "word": "checklist-add",
          "line": "/work checklist-add [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...>",
          "sentence": "\"{title}\" is put on the checklist (your to-do list of things to do in this project) as a new item, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "checklist-remove",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": [
            {
              "id": "title",
              "label": "Title",
              "help": "What there is to do",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            },
            {
              "id": "owner",
              "label": "For whom",
              "help": "Who the item is for",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": {
                "default": "",
                "defaultMeans": "nobody in particular"
              },
              "typed": {
                "flag": "--owner"
              }
            },
            {
              "id": "notes",
              "label": "Notes",
              "help": "Anything to remember about it",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no notes"
              },
              "typed": {
                "flag": "--notes"
              }
            },
            {
              "id": "source",
              "label": "Where it came from",
              "help": "A short label for where the item came from",
              "kind": "text",
              "freeTextReason": "a label you choose",
              "required": {
                "default": "",
                "defaultMeans": "added by hand"
              },
              "typed": {
                "flag": "--source"
              }
            }
          ]
        },
        {
          "id": "checklist-edit",
          "capability": {
            "id": "work.checklist-edit",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Change a checklist item",
          "word": "checklist-edit",
          "line": "/work checklist-edit <item> [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...>",
          "sentence": "Item {item} becomes \"{title}\", with the other details you gave, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": [
            {
              "id": "item",
              "label": "Item",
              "help": "The items on the checklist",
              "kind": "choice",
              "choices": {
                "list": "work.checklist"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "title",
              "label": "Title",
              "help": "What there is to do (change it or keep it)",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            },
            {
              "id": "owner",
              "label": "For whom",
              "help": "Who the item is for; - clears it",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": {
                "default": "",
                "defaultMeans": "stays as it is; - clears it"
              },
              "typed": {
                "flag": "--owner"
              }
            },
            {
              "id": "notes",
              "label": "Notes",
              "help": "Anything to remember about it; - clears them",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "stay as they are; - clears them"
              },
              "typed": {
                "flag": "--notes"
              }
            },
            {
              "id": "source",
              "label": "Where it came from",
              "help": "A short label for where the item came from; - clears it",
              "kind": "text",
              "freeTextReason": "a label you choose",
              "required": {
                "default": "",
                "defaultMeans": "stays as it is; - clears it"
              },
              "typed": {
                "flag": "--source"
              }
            }
          ]
        },
        {
          "id": "checklist-mark",
          "capability": {
            "id": "work.checklist-mark",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Mark a checklist item done, blocked or another state",
          "word": "checklist-mark",
          "line": "/work checklist-mark <item> <state>",
          "sentence": "Item {item} is marked {state} until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": [
            {
              "id": "item",
              "label": "Item",
              "help": "The items on the checklist",
              "kind": "choice",
              "choices": {
                "list": "work.checklist"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "state",
              "label": "State",
              "help": "Where the item stands",
              "kind": "choice",
              "choices": [
                {
                  "value": "pending",
                  "label": "Not started"
                },
                {
                  "value": "in_progress",
                  "label": "In progress"
                },
                {
                  "value": "blocked",
                  "label": "Blocked"
                },
                {
                  "value": "done",
                  "label": "Done"
                },
                {
                  "value": "failed",
                  "label": "Failed"
                },
                {
                  "value": "cancelled",
                  "label": "Cancelled"
                }
              ],
              "required": true,
              "typed": {
                "position": 2
              }
            }
          ]
        },
        {
          "id": "checklist-next",
          "capability": {
            "id": "work.checklist-next",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Move a checklist item to its next state",
          "word": "checklist-next",
          "line": "/work checklist-next <item>",
          "sentence": "Item {item} moves on one state (not started, in progress, done, then back to not started) until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": [
            {
              "id": "item",
              "label": "Item",
              "help": "The items on the checklist",
              "kind": "choice",
              "choices": {
                "list": "work.checklist"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "checklist-remove",
          "capability": {
            "id": "work.checklist-remove",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Take an item off the checklist",
          "word": "checklist-remove",
          "line": "/work checklist-remove <item>",
          "sentence": "Item {item} is deleted from the checklist.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": [
            {
              "id": "item",
              "label": "Item",
              "help": "The items on the checklist",
              "kind": "choice",
              "choices": {
                "list": "work.checklist"
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "checklist-clear-done",
          "capability": {
            "id": "work.checklist-clear-done",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Clear the finished checklist items",
          "word": "checklist-clear-done",
          "line": "/work checklist-clear-done",
          "sentence": "Every checklist item that is done or cancelled is deleted.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "The checklist is kept by the program holding the conversation, in its project."
          },
          "inputs": []
        },
        {
          "id": "tasks",
          "capability": {
            "id": "work.tasks",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See your tasks",
          "word": "tasks",
          "line": "/work tasks [--status <only>] [--kind <kind>]",
          "sentence": "Shows the tasks here and on the daemon, newest first, with their state, kind and owner.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "status",
              "label": "Only",
              "help": "Tasks in one state",
              "kind": "choice",
              "choices": [
                {
                  "value": "queued",
                  "label": "Waiting to start"
                },
                {
                  "value": "running",
                  "label": "Running"
                },
                {
                  "value": "blocked",
                  "label": "Paused or blocked"
                },
                {
                  "value": "completed",
                  "label": "Done"
                },
                {
                  "value": "failed",
                  "label": "Failed"
                },
                {
                  "value": "cancelled",
                  "label": "Cancelled"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "every state"
              },
              "typed": {
                "flag": "--status"
              }
            },
            {
              "id": "kind",
              "label": "Kind",
              "help": "Tasks of one kind",
              "kind": "choice",
              "choices": [
                {
                  "value": "exec",
                  "label": "A command"
                },
                {
                  "value": "agent",
                  "label": "An agent"
                },
                {
                  "value": "acp",
                  "label": "A hosted coding agent"
                },
                {
                  "value": "scheduler",
                  "label": "A scheduled run"
                },
                {
                  "value": "daemon",
                  "label": "Daemon work"
                },
                {
                  "value": "mcp",
                  "label": "A tool server call"
                },
                {
                  "value": "plugin",
                  "label": "A plugin"
                },
                {
                  "value": "integration",
                  "label": "An integration"
                }
              ],
              "required": {
                "default": "",
                "defaultMeans": "every kind"
              },
              "typed": {
                "flag": "--kind"
              }
            }
          ]
        },
        {
          "id": "task",
          "capability": {
            "id": "work.task",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See one task",
          "word": "task",
          "line": "/work task <task>",
          "sentence": "Shows task {task}: its state, owner, times, parent and children, and where it runs.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks here and on the daemon, newest first",
              "kind": "choice",
              "choices": {
                "list": "tasks",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "task-output",
          "capability": {
            "id": "work.task-output",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See what a task produced",
          "word": "task-output",
          "line": "/work task-output <task>",
          "sentence": "Shows the result of task {task}, or its error.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks here and on the daemon, newest first",
              "kind": "choice",
              "choices": {
                "list": "tasks",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "processes",
          "capability": {
            "id": "work.processes",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "See commands running in the background",
          "word": "processes",
          "line": "/work processes",
          "sentence": "Lists the commands running in the background here, which have finished, and whether a running one can be given input, a terminal, or sudo.",
          "done": "",
          "touches": "reads",
          "lasts": "not-a-change",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": []
        },
        {
          "id": "task-add",
          "capability": {
            "id": "work.task-add",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Add a task to run here",
          "word": "task-add",
          "line": "/work task-add <kind> <owner> <title...>",
          "sentence": "Task {title} ({kind}, for {owner}) is added to this program and waits to be started, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "task-cancel",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "kind",
              "label": "Kind",
              "help": "What runs it",
              "kind": "choice",
              "choices": [
                {
                  "value": "exec",
                  "label": "A command"
                },
                {
                  "value": "agent",
                  "label": "An agent"
                },
                {
                  "value": "acp",
                  "label": "A hosted coding agent"
                },
                {
                  "value": "scheduler",
                  "label": "A scheduled run"
                },
                {
                  "value": "daemon",
                  "label": "Daemon work"
                },
                {
                  "value": "mcp",
                  "label": "A tool server call"
                },
                {
                  "value": "plugin",
                  "label": "A plugin"
                },
                {
                  "value": "integration",
                  "label": "An integration"
                }
              ],
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "owner",
              "label": "Owner",
              "help": "Who or what it belongs to, such as engineer",
              "kind": "text",
              "freeTextReason": "a name you choose",
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "title",
              "label": "Title",
              "help": "What it is",
              "kind": "text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-start",
          "capability": {
            "id": "work.task-start",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Start a waiting task",
          "word": "task-start",
          "line": "/work task-start <task>",
          "sentence": "Task {task} starts now, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "task-pause",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            }
          ]
        },
        {
          "id": "task-change",
          "capability": {
            "id": "work.task-change",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Change a task's title, description or result",
          "word": "task-change",
          "line": "/work task-change <task> <what changes> <new text...>",
          "sentence": "{field} of task {task} becomes \"{value}\", until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks here and on the daemon, newest first",
              "kind": "choice",
              "choices": {
                "list": "tasks",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "field",
              "label": "What changes",
              "help": "Which part of the task",
              "kind": "choice",
              "choices": [
                {
                  "value": "title",
                  "label": "The title"
                },
                {
                  "value": "description",
                  "label": "The description"
                },
                {
                  "value": "result",
                  "label": "The result"
                }
              ],
              "required": true,
              "typed": {
                "position": 2
              }
            },
            {
              "id": "value",
              "label": "New text",
              "help": "What it says now",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-done",
          "capability": {
            "id": "work.task-done",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Mark a task done",
          "word": "task-done",
          "line": "/work task-done <task> [<result...>]",
          "sentence": "Task {task} is marked done, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "result",
              "label": "Result",
              "help": "What it produced",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no result"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-failed",
          "capability": {
            "id": "work.task-failed",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Mark a task failed",
          "word": "task-failed",
          "line": "/work task-failed <task> <what went wrong...>",
          "sentence": "Task {task} is marked failed with \"{error}\", until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "task-retry",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "error",
              "label": "What went wrong",
              "help": "Kept as its error",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": true,
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-pause",
          "capability": {
            "id": "work.task-pause",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Pause a task",
          "word": "task-pause",
          "line": "/work task-pause <task> [<note...>]",
          "sentence": "Task {task} waits where it is, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "task-resume",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "note",
              "label": "Note",
              "help": "Why, kept with the task",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-resume",
          "capability": {
            "id": "work.task-resume",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Resume a paused task",
          "word": "task-resume",
          "line": "/work task-resume <task> [<note...>]",
          "sentence": "Task {task} goes on from where it waited, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "undoneBy": "task-pause",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "note",
              "label": "Note",
              "help": "Why, kept with the task",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-cancel",
          "capability": {
            "id": "work.task-cancel",
            "group": "work",
            "home": "session",
            "repeat": "safe"
          },
          "label": "Cancel a task",
          "button": "Stop the task",
          "word": "task-cancel",
          "line": "/work task-cancel <task> [<note...>]",
          "sentence": "Task {task} is stopped and marked cancelled.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "cannot-be-undone",
          "riskWords": "cannot be undone",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that have not finished",
              "kind": "choice",
              "choices": {
                "list": "tasks.open",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "note",
              "label": "Note",
              "help": "Why, kept with the task",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        },
        {
          "id": "task-retry",
          "capability": {
            "id": "work.task-retry",
            "group": "work",
            "home": "session",
            "repeat": "unsafe"
          },
          "label": "Run a failed task again",
          "word": "task-retry",
          "line": "/work task-retry <task> [<note...>]",
          "sentence": "Task {task} is queued to run again, until you change it.",
          "done": "",
          "touches": "this-machine",
          "lasts": "kept",
          "risk": "none",
          "operator": {
            "terminalOnly": "Tasks are run by the program that started them; the daemon's are reached through it."
          },
          "inputs": [
            {
              "id": "task",
              "label": "Task",
              "help": "Tasks that failed or were cancelled",
              "kind": "choice",
              "choices": {
                "list": "tasks.ended",
                "allowOther": {
                  "reason": "a task id"
                }
              },
              "required": true,
              "typed": {
                "position": 1
              }
            },
            {
              "id": "note",
              "label": "Note",
              "help": "Why, kept with the task",
              "kind": "long-text",
              "freeTextReason": "your own words",
              "required": {
                "default": "",
                "defaultMeans": "no note"
              },
              "typed": {
                "tail": true
              }
            }
          ]
        }
      ]
    }
  ],
  "lists": {
    "about-me.fields": {
      "method": "profile.read",
      "input": {},
      "rows": {
        "from": "sections",
        "each": "fields",
        "value": "fieldId",
        "label": "label"
      }
    },
    "about-me.lines": {
      "method": "profile.read",
      "input": {},
      "rows": {
        "from": "sections",
        "where": {
          "field": "heading",
          "equals": "{section}"
        },
        "each": "prose",
        "value": "text",
        "label": "text"
      }
    },
    "about-me.sections": {
      "method": "profile.read",
      "input": {},
      "rows": {
        "from": "sections",
        "value": "heading",
        "label": "heading"
      }
    },
    "accounts.providers": {
      "method": "capabilities.run",
      "input": {
        "id": "accounts.review"
      },
      "rows": {
        "from": "data.providers",
        "value": "providerId",
        "label": "providerId",
        "state": "authFreshness"
      }
    },
    "agent-home.homes": {
      "method": "capabilities.run",
      "input": {
        "id": "agent-home.list"
      },
      "rows": {
        "from": "data.homes",
        "value": "id",
        "label": "id",
        "detail": "home",
        "state": "state"
      }
    },
    "agent-home.starters": {
      "method": "capabilities.run",
      "input": {
        "id": "agent-home.starters"
      },
      "rows": {
        "from": "data.starters",
        "value": "id",
        "label": "name",
        "detail": "description",
        "state": "state"
      }
    },
    "agents.archetypes": {
      "terminalOnly": "Archetypes are read from this project's agents folder by the terminal app."
    },
    "agents.groups": {
      "terminalOnly": "Agents run in the terminal app that started them."
    },
    "agents.handed-off": {
      "method": "capabilities.run",
      "input": {
        "id": "agents.handed-off"
      },
      "rows": {
        "from": "data.handedOff",
        "value": "sessionId",
        "label": "task",
        "detail": "createdAt",
        "state": "state"
      }
    },
    "agents.hostable": {
      "method": "capabilities.run",
      "input": {
        "id": "agents.hostable"
      },
      "rows": {
        "from": "data.agents",
        "value": "id",
        "label": "title",
        "detail": "binaryPath"
      }
    },
    "agents.running": {
      "terminalOnly": "Agents run in the terminal app that started them."
    },
    "artifacts": {
      "method": "capabilities.run",
      "input": {
        "id": "artifacts.list"
      },
      "rows": {
        "from": "data.artifacts",
        "value": "id",
        "label": "name",
        "detail": "mimeType",
        "state": "kind"
      }
    },
    "auth.providers": {
      "method": "capabilities.run",
      "input": {
        "id": "auth.review"
      },
      "rows": {
        "from": "data.providers",
        "value": "provider",
        "label": "provider",
        "state": "freshness"
      }
    },
    "calendar.events": {
      "method": "calendar.events.list",
      "input": {},
      "rows": {
        "from": "events",
        "value": "id",
        "label": "title",
        "detail": "start"
      }
    },
    "calendar.subscriptions": {
      "method": "capabilities.run",
      "input": {
        "id": "calendar.subscriptions"
      },
      "rows": {
        "from": "data.feeds",
        "value": "name",
        "label": "name",
        "detail": "site"
      }
    },
    "channels": {
      "method": "channels.status",
      "input": {},
      "rows": {
        "from": "channels",
        "value": "surface",
        "label": "surface",
        "state": "state"
      }
    },
    "channels.profiles": {
      "method": "channels.profiles.list",
      "input": {},
      "rows": {
        "from": "bindings",
        "value": "surfaceKind",
        "label": "surfaceKind",
        "detail": "model"
      }
    },
    "channels.projects": {
      "method": "workspaces.registrations.list",
      "input": {},
      "rows": {
        "from": "workspaces",
        "value": "root",
        "label": "root"
      }
    },
    "checkpoint.turns": {
      "terminalOnly": "The turns are the open conversation's, in the terminal app."
    },
    "checkpoints": {
      "terminalOnly": "Checkpoints of this workspace are kept by the terminal app."
    },
    "ci.watches": {
      "method": "ci.watches.list",
      "input": {},
      "rows": {
        "from": "watches",
        "value": "id",
        "label": "repo",
        "detail": "deliveryChannel",
        "state": "lastOverall"
      }
    },
    "cluster.setting-differences": {
      "method": "capabilities.run",
      "input": {
        "id": "cluster.differences"
      },
      "rows": {
        "from": "data.settings",
        "value": "path",
        "label": "path",
        "detail": "shown"
      }
    },
    "composer.pastes": {
      "terminalOnly": "Pastes are held in the terminal app's composer."
    },
    "deeplink.views": {
      "terminalOnly": "the links open views of this terminal"
    },
    "devices.captures": {
      "method": "devices.artifacts.list",
      "input": {},
      "rows": {
        "from": "artifacts",
        "value": "artifactId",
        "label": "capabilityId",
        "detail": "nodeId"
      }
    },
    "devices.grants": {
      "method": "devices.grants.list",
      "input": {},
      "rows": {
        "from": "grants",
        "value": "grantId",
        "label": "capabilityTitle",
        "detail": "nodeId"
      }
    },
    "devices.pair-requests": {
      "method": "remote.pair.requests.list",
      "input": {},
      "rows": {
        "from": "requests",
        "value": "id",
        "label": "label",
        "detail": "requestedId"
      }
    },
    "devices.relay-codes": {
      "method": "relay.codes.list",
      "input": {},
      "rows": {
        "from": "codes",
        "value": "id",
        "label": "name"
      }
    },
    "devices.tokens": {
      "method": "pairing.tokens.list",
      "input": {},
      "rows": {
        "from": "tokens",
        "value": "id",
        "label": "name"
      }
    },
    "documents": {
      "method": "capabilities.run",
      "input": {
        "id": "documents.list"
      },
      "rows": {
        "from": "data.documents",
        "value": "id",
        "label": "title",
        "state": "status"
      }
    },
    "documents.comments": {
      "method": "capabilities.run",
      "input": {
        "id": "documents.list"
      },
      "rows": {
        "from": "data.documents",
        "value": "id",
        "label": "body",
        "where": {
          "field": "id",
          "equals": "{document}"
        },
        "each": "comments",
        "state": "state"
      }
    },
    "documents.suggestions": {
      "method": "capabilities.run",
      "input": {
        "id": "documents.list"
      },
      "rows": {
        "from": "data.documents",
        "value": "id",
        "label": "summary",
        "where": {
          "field": "id",
          "equals": "{document}"
        },
        "each": "suggestions",
        "state": "state"
      }
    },
    "effort.levels": {
      "terminalOnly": "The levels belong to the model this terminal app uses."
    },
    "guidance.current": {
      "terminalOnly": "Guidance reads this terminal's session."
    },
    "health.failure-reports": {
      "terminalOnly": "Failure reports are kept by the terminal app for its own session."
    },
    "held-calls": {
      "terminalOnly": "Held calls belong to the terminal session that held them."
    },
    "hooks.managed": {
      "method": "capabilities.run",
      "input": {
        "id": "hooks.contracts"
      },
      "rows": {
        "from": "data.managed",
        "value": "name",
        "label": "name",
        "detail": "detail",
        "state": "state"
      }
    },
    "hooks.managed-entries": {
      "method": "capabilities.run",
      "input": {
        "id": "hooks.contracts"
      },
      "rows": {
        "from": "data.entries",
        "value": "name",
        "label": "name",
        "detail": "detail",
        "state": "state"
      }
    },
    "hosted.running-tools": {
      "terminalOnly": "The running tools are those of the session this terminal joined."
    },
    "hosted.sessions": {
      "method": "sessions.hosted.list",
      "input": {},
      "rows": {
        "from": "sessions",
        "value": "id",
        "label": "title",
        "state": "status"
      }
    },
    "inbox.all": {
      "method": "inbox.list",
      "input": {
        "status": "all"
      },
      "rows": {
        "from": "items",
        "value": "id",
        "label": "title",
        "state": "status"
      }
    },
    "inbox.decisions": {
      "method": "inbox.list",
      "input": {
        "status": "open",
        "kinds": [
          "decision"
        ]
      },
      "rows": {
        "from": "items",
        "value": "id",
        "label": "title"
      }
    },
    "inbox.my-requests": {
      "method": "inbox.list",
      "input": {
        "status": "open",
        "kinds": [
          "approval"
        ]
      },
      "rows": {
        "from": "items",
        "value": "id",
        "label": "title"
      }
    },
    "inbox.open": {
      "method": "inbox.list",
      "input": {
        "status": "open"
      },
      "rows": {
        "from": "items",
        "value": "id",
        "label": "title",
        "state": "kind"
      }
    },
    "keys.actions": {
      "terminalOnly": "Keys belong to the terminal program that reads them."
    },
    "knowledge.connectors": {
      "method": "knowledge.connectors.list",
      "input": {},
      "rows": {
        "from": "connectors",
        "value": "id",
        "label": "displayName",
        "detail": "description"
      }
    },
    "knowledge.issues": {
      "method": "knowledge.issues.list",
      "input": {},
      "rows": {
        "from": "issues",
        "value": "id",
        "label": "message",
        "detail": "code",
        "state": "severity"
      }
    },
    "knowledge.runs.active": {
      "method": "knowledge.job-runs.list",
      "input": {},
      "rows": {
        "from": "runs",
        "value": "id",
        "label": "jobId",
        "state": "status"
      }
    },
    "local-auth.sessions": {
      "method": "local_auth.status",
      "input": {},
      "rows": {
        "from": "sessions",
        "value": "id",
        "label": "username",
        "detail": "id"
      }
    },
    "local-auth.users": {
      "method": "local_auth.status",
      "input": {},
      "rows": {
        "from": "users",
        "value": "username",
        "label": "username"
      }
    },
    "mail.inbox": {
      "method": "email.inbox.list",
      "input": {},
      "rows": {
        "from": "messages",
        "value": "uid",
        "label": "subject",
        "detail": "from"
      }
    },
    "managed.profiles": {
      "method": "capabilities.run",
      "input": {
        "id": "presets.list"
      },
      "rows": {
        "from": "data.presets",
        "value": "id",
        "label": "name"
      }
    },
    "managed.rollbacks": {
      "method": "capabilities.run",
      "input": {
        "id": "managed.review"
      },
      "rows": {
        "from": "data.rollbacks",
        "value": "id",
        "label": "name"
      }
    },
    "marketplace.backups": {
      "terminalOnly": "The backups are read for the entry chosen in the same form."
    },
    "marketplace.catalog": {
      "method": "capabilities.run",
      "input": {
        "id": "marketplace.browse"
      },
      "rows": {
        "from": "data.entries",
        "where": {
          "field": "kind",
          "equals": "{kind}"
        },
        "value": "id",
        "label": "name",
        "detail": "summary"
      }
    },
    "marketplace.installed": {
      "method": "capabilities.run",
      "input": {
        "id": "marketplace.installed"
      },
      "rows": {
        "from": "data.installed",
        "where": {
          "field": "kind",
          "equals": "{kind}"
        },
        "value": "id",
        "label": "name",
        "state": "scope"
      }
    },
    "mcp.servers": {
      "method": "mcp.config.get",
      "input": {},
      "rows": {
        "from": "servers",
        "value": "name",
        "label": "name",
        "detail": "source.path"
      }
    },
    "mcp.servers.held-back": {
      "method": "mcp.servers.list",
      "input": {},
      "rows": {
        "from": "security",
        "where": {
          "field": "schemaFreshness",
          "equals": "quarantined"
        },
        "value": "name",
        "label": "name",
        "detail": "quarantineReason"
      }
    },
    "mcp.tools": {
      "method": "mcp.tools.list",
      "input": {},
      "rows": {
        "from": "tools",
        "where": {
          "field": "serverName",
          "equals": "{server}"
        },
        "value": "toolName",
        "label": "toolName",
        "detail": "description"
      }
    },
    "mcp.tools.blocked": {
      "method": "mcp.config.get",
      "input": {},
      "rows": {
        "from": "servers",
        "where": {
          "field": "name",
          "equals": "{server}"
        },
        "each": "deniedTools",
        "value": ".",
        "label": "."
      }
    },
    "mcp.tools.exempt": {
      "method": "mcp.config.get",
      "input": {},
      "rows": {
        "from": "servers",
        "where": {
          "field": "name",
          "equals": "{server}"
        },
        "each": "allowedTools",
        "value": ".",
        "label": "."
      }
    },
    "media.providers": {
      "terminalOnly": "The providers that make media are picked out of every media provider here."
    },
    "memory.copies": {
      "method": "memory.snapshots.list",
      "input": {},
      "rows": {
        "from": "snapshots",
        "value": "name",
        "label": "name",
        "detail": "reason"
      }
    },
    "memory.file-proposals": {
      "terminalOnly": "Memory files live in the terminal program's project."
    },
    "memory.records": {
      "method": "memory.records.list",
      "input": {},
      "rows": {
        "from": "records",
        "value": "id",
        "label": "summary",
        "detail": "id",
        "state": "cls"
      }
    },
    "models": {
      "method": "models.list",
      "input": {},
      "rows": {
        "from": "providers",
        "each": "models",
        "value": "registryKey",
        "label": "label",
        "detail": "provider"
      }
    },
    "models.all": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.models",
        "value": "registryKey",
        "label": "label",
        "detail": "provider"
      }
    },
    "models.backups": {
      "terminalOnly": "Fallback models are kept in the daemon's settings."
    },
    "models.pinned": {
      "method": "capabilities.run",
      "input": {
        "id": "pin.list"
      },
      "rows": {
        "from": "data.pinned",
        "value": "registryKey",
        "label": "registryKey"
      }
    },
    "my-skills": {
      "method": "capabilities.run",
      "input": {
        "id": "my-skills.list"
      },
      "rows": {
        "from": "data.skills",
        "value": "id",
        "label": "name",
        "state": "state"
      }
    },
    "my-skills.bundles": {
      "method": "capabilities.run",
      "input": {
        "id": "my-skills.bundles"
      },
      "rows": {
        "from": "data.bundles",
        "value": "id",
        "label": "name",
        "state": "state"
      }
    },
    "my-skills.discovered": {
      "method": "capabilities.run",
      "input": {
        "id": "my-skills.discover"
      },
      "rows": {
        "from": "data.files",
        "value": "name",
        "label": "name",
        "state": "origin"
      }
    },
    "notes": {
      "method": "capabilities.run",
      "input": {
        "id": "notes.list"
      },
      "rows": {
        "from": "data.notes",
        "value": "id",
        "label": "title",
        "detail": "summary",
        "state": "review"
      }
    },
    "notify.failed": {
      "method": "notifications.deadLetters.list",
      "input": {},
      "rows": {
        "from": "entries",
        "value": "id",
        "label": "summary",
        "detail": "channel"
      }
    },
    "notify.webhooks": {
      "method": "capabilities.run",
      "input": {
        "id": "notify.list"
      },
      "rows": {
        "from": "data.addresses",
        "value": "number",
        "label": "shown"
      }
    },
    "payments.cards": {
      "method": "capabilities.run",
      "input": {
        "id": "payments.cards"
      },
      "rows": {
        "from": "data.cards",
        "value": "id",
        "label": "name",
        "detail": "detail"
      }
    },
    "payments.repeats": {
      "method": "capabilities.run",
      "input": {
        "id": "payments.repeats"
      },
      "rows": {
        "from": "data.authorizations",
        "value": "id",
        "label": "name",
        "detail": "detail"
      }
    },
    "payments.shops": {
      "method": "payments.purchases.list",
      "input": {},
      "rows": {
        "from": "purchases",
        "value": "merchantDomain",
        "label": "merchantDomain"
      }
    },
    "permissions.rules": {
      "method": "permissions.rules.list",
      "input": {},
      "rows": {
        "from": "rules",
        "value": "id",
        "label": "description",
        "state": "effect"
      }
    },
    "personas": {
      "method": "capabilities.run",
      "input": {
        "id": "personas.list"
      },
      "rows": {
        "from": "data.personas",
        "value": "id",
        "label": "name",
        "detail": "description",
        "state": "review"
      }
    },
    "personas.discovered": {
      "method": "capabilities.run",
      "input": {
        "id": "personas.discover"
      },
      "rows": {
        "from": "data.files",
        "value": "name",
        "label": "name",
        "detail": "path",
        "state": "origin"
      }
    },
    "plugin.catalog": {
      "method": "capabilities.run",
      "input": {
        "id": "plugin.catalog"
      },
      "rows": {
        "from": "data.entries",
        "value": "id",
        "label": "name",
        "detail": "summary"
      }
    },
    "plugins": {
      "method": "capabilities.run",
      "input": {
        "id": "plugin.list"
      },
      "rows": {
        "from": "data.plugins",
        "value": "name",
        "label": "name",
        "detail": "description",
        "state": "state"
      }
    },
    "principals": {
      "method": "principals.list",
      "input": {},
      "rows": {
        "from": "principals",
        "value": "id",
        "label": "name",
        "state": "kind"
      }
    },
    "providers": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.providers",
        "value": "id",
        "label": "id",
        "state": "signIn"
      }
    },
    "providers.custom": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.providers",
        "where": {
          "field": "custom",
          "equals": "true"
        },
        "value": "id",
        "label": "id"
      }
    },
    "providers.models": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.models",
        "where": {
          "field": "provider",
          "equals": "{provider}"
        },
        "value": "registryKey",
        "label": "label"
      }
    },
    "queue.messages": {
      "terminalOnly": "The queue is the terminal app's composer."
    },
    "remote.artifacts": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.artifacts",
        "value": "id",
        "label": "summary",
        "state": "status"
      }
    },
    "remote.connections": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.connections",
        "value": "id",
        "label": "label",
        "state": "transportState"
      }
    },
    "remote.pool-runners": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.pools",
        "where": {
          "field": "id",
          "equals": "{pool}"
        },
        "each": "runnerIds",
        "value": ".",
        "label": "."
      }
    },
    "remote.pools": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.pools",
        "value": "id",
        "label": "label"
      }
    },
    "remote.runners": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.contracts",
        "value": "runnerId",
        "label": "label"
      }
    },
    "remote.supervised": {
      "method": "capabilities.run",
      "input": {
        "id": "remote.list"
      },
      "rows": {
        "from": "data.supervised",
        "value": "runnerId",
        "label": "label"
      }
    },
    "replay.runs": {
      "terminalOnly": "Recorded runs are kept by the terminal app."
    },
    "routines": {
      "method": "capabilities.run",
      "input": {
        "id": "routines.list"
      },
      "rows": {
        "from": "data.routines",
        "value": "id",
        "label": "name",
        "detail": "description",
        "state": "state"
      }
    },
    "routines.discovered": {
      "method": "capabilities.run",
      "input": {
        "id": "routines.discover"
      },
      "rows": {
        "from": "data.files",
        "value": "name",
        "label": "name",
        "detail": "path",
        "state": "origin"
      }
    },
    "routines.receipts": {
      "method": "capabilities.run",
      "input": {
        "id": "routines.receipts"
      },
      "rows": {
        "from": "data.receipts",
        "value": "id",
        "label": "schedule",
        "detail": "createdAt",
        "state": "state"
      }
    },
    "schedules": {
      "method": "automation.schedules.list",
      "input": {},
      "rows": {
        "from": "jobs",
        "value": "id",
        "label": "name",
        "detail": "description"
      }
    },
    "schedules.paused": {
      "method": "automation.schedules.list",
      "input": {},
      "rows": {
        "from": "jobs",
        "where": {
          "field": "enabled",
          "equals": "false"
        },
        "value": "id",
        "label": "name",
        "detail": "description"
      }
    },
    "schedules.running": {
      "method": "automation.schedules.list",
      "input": {},
      "rows": {
        "from": "jobs",
        "where": {
          "field": "enabled",
          "equals": "true"
        },
        "value": "id",
        "label": "name",
        "detail": "description"
      }
    },
    "secrets.stored": {
      "method": "capabilities.run",
      "input": {
        "id": "secrets.list"
      },
      "rows": {
        "from": "data.secrets",
        "value": "key",
        "label": "key",
        "state": "detail"
      }
    },
    "secrets.unconfirmed": {
      "method": "capabilities.run",
      "input": {
        "id": "secrets.list"
      },
      "rows": {
        "from": "data.waiting",
        "value": "key",
        "label": "key",
        "detail": "path"
      }
    },
    "security.sandbox-sessions": {
      "terminalOnly": "Sandbox sessions belong to the terminal app that started them."
    },
    "services": {
      "method": "capabilities.run",
      "input": {
        "id": "services.list"
      },
      "rows": {
        "from": "data.services",
        "value": "name",
        "label": "name",
        "detail": "address",
        "state": "state"
      }
    },
    "services.pending": {
      "method": "capabilities.run",
      "input": {
        "id": "services.list"
      },
      "rows": {
        "from": "data.pending",
        "value": "name",
        "label": "name",
        "detail": "sends"
      }
    },
    "sessions.branches": {
      "terminalOnly": "Branches belong to the conversation open in the terminal app."
    },
    "sessions.handoffs.waiting": {
      "terminalOnly": "The task graph is kept in the project by the terminal programs."
    },
    "sessions.saved": {
      "method": "sessions.list",
      "input": {},
      "rows": {
        "from": "sessions",
        "value": "id",
        "label": "title"
      }
    },
    "sessions.tree-nodes": {
      "terminalOnly": "The conversation tree belongs to the conversation open in the terminal program."
    },
    "settings": {
      "terminalOnly": "The web UI lists every setting in its settings dialog."
    },
    "settings-sync.conflicts": {
      "method": "capabilities.run",
      "input": {
        "id": "settings-sync.conflicts"
      },
      "rows": {
        "from": "data.conflicts",
        "value": "key",
        "label": "key",
        "detail": "owner"
      }
    },
    "skills.catalog": {
      "method": "capabilities.run",
      "input": {
        "id": "skills.list"
      },
      "rows": {
        "from": "data.published",
        "value": "id",
        "label": "name"
      }
    },
    "subscriptions.available": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.available",
        "value": ".",
        "label": "."
      }
    },
    "subscriptions.pending": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.pending",
        "value": "provider",
        "label": "provider"
      }
    },
    "subscriptions.stored": {
      "method": "capabilities.run",
      "input": {
        "id": "provider.list"
      },
      "rows": {
        "from": "data.stored",
        "value": "provider",
        "label": "provider"
      }
    },
    "tasks": {
      "method": "tasks.list",
      "input": {},
      "rows": {
        "from": "tasks",
        "value": "id",
        "label": "title",
        "detail": "kind",
        "state": "status"
      }
    },
    "tasks.ended": {
      "terminalOnly": "A task this program runs is retried from it."
    },
    "tasks.open": {
      "terminalOnly": "A task that is not finished is changed from the program that runs it."
    },
    "telegram.configurations": {
      "method": "inbound.telegram.list",
      "input": {},
      "rows": {
        "from": "records",
        "value": "configurationId",
        "label": "configurationId"
      }
    },
    "telegram.messages": {
      "method": "inbound.telegram.list",
      "input": {},
      "rows": {
        "from": "records",
        "value": "id",
        "label": "state"
      }
    },
    "telegram.waiting": {
      "method": "inbound.telegram.list",
      "input": {},
      "rows": {
        "from": "pending",
        "value": "approvalId",
        "label": "outcome"
      }
    },
    "templates": {
      "method": "capabilities.run",
      "input": {
        "id": "template.list"
      },
      "rows": {
        "from": "data.templates",
        "value": "name",
        "label": "name",
        "detail": "preview"
      }
    },
    "tools": {
      "terminalOnly": "The tools are the terminal program's own."
    },
    "triggers": {
      "method": "watchers.triggers.list",
      "input": {},
      "rows": {
        "from": "triggers",
        "value": "id",
        "label": "label",
        "detail": "watching",
        "state": "state"
      }
    },
    "triggers.commands": {
      "method": "watchers.triggers.grant.list",
      "input": {},
      "rows": {
        "from": "grants",
        "value": "id",
        "label": "id",
        "detail": "command"
      }
    },
    "work.answers": {
      "method": "capabilities.run",
      "input": {
        "id": "work.list"
      },
      "rows": {
        "from": "data.works",
        "each": "run.answerChoices",
        "eachWhere": {
          "field": "question",
          "equals": "{question}"
        },
        "value": "value",
        "label": "label"
      }
    },
    "work.checklist": {
      "terminalOnly": "The checklist is read by the program holding the conversation in its project."
    },
    "work.failed-steps": {
      "method": "capabilities.run",
      "input": {
        "id": "work.list"
      },
      "rows": {
        "from": "data.works",
        "where": {
          "field": "id",
          "equals": "{work}"
        },
        "each": "run.failedSteps",
        "value": "id",
        "label": "title"
      }
    },
    "work.items": {
      "method": "capabilities.run",
      "input": {
        "id": "work.list"
      },
      "rows": {
        "from": "data.works",
        "value": "id",
        "label": "title",
        "state": "state"
      }
    },
    "work.questions": {
      "method": "capabilities.run",
      "input": {
        "id": "work.list"
      },
      "rows": {
        "from": "data.works",
        "where": {
          "field": "id",
          "equals": "{work}"
        },
        "each": "run.questions",
        "value": "id",
        "label": "question"
      }
    },
    "work.steps": {
      "method": "capabilities.run",
      "input": {
        "id": "work.list"
      },
      "rows": {
        "from": "data.works",
        "where": {
          "field": "id",
          "equals": "{work}"
        },
        "each": "run.steps",
        "value": "id",
        "label": "title",
        "state": "status"
      }
    },
    "worktrees": {
      "terminalOnly": "The worktree list is read from this program's project."
    }
  }
};
