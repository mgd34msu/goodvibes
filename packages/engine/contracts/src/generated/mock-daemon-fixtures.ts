import type { MockDaemonFixtureMap } from '../testing/mock-daemon.js';

/**
 * GENERATED, do not edit. Regenerate with `bun run refresh:contracts`.
 *
 * A schema-valid sample response per cataloged operator method, generated
 * from the contract's own output schemas (see testing/mock-daemon.ts). The
 * webui Playwright mocks and Home Assistant test fixtures generate from this
 * instead of hand-authoring a response per method.
 */
export const MOCK_DAEMON_FIXTURES: MockDaemonFixtureMap = {
  "accounts.snapshot": {
    "methodId": "accounts.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/accounts"
    },
    "status": 200,
    "body": {
      "capturedAt": 0,
      "providers": [
        {
          "providerId": "sample",
          "active": false,
          "modelCount": 0,
          "configured": false,
          "oauthReady": false,
          "pendingLogin": false,
          "availableRoutes": [
            "api-key"
          ],
          "preferredRoute": "api-key",
          "activeRoute": "api-key",
          "activeRouteReason": "sample",
          "authFreshness": "healthy",
          "fallbackRoute": "api-key",
          "fallbackRisk": "sample",
          "expiresAt": 0,
          "tokenType": "sample",
          "notes": [
            "sample"
          ],
          "usageWindows": [
            {
              "label": "sample",
              "detail": "sample"
            }
          ],
          "issues": [
            "sample"
          ],
          "recommendedActions": [
            {
              "description": "sample",
              "command": {
                "name": "sample",
                "args": [
                  "sample"
                ]
              }
            }
          ],
          "routeRecords": [
            {
              "route": "api-key",
              "usable": false,
              "freshness": "healthy",
              "detail": "sample",
              "issues": [
                "sample"
              ]
            }
          ]
        }
      ],
      "configuredCount": 0,
      "issueCount": 0
    }
  },
  "acp.agents.list": {
    "methodId": "acp.agents.list",
    "http": null,
    "status": 200,
    "body": {
      "agents": [
        {
          "id": "sample",
          "title": "sample",
          "binaryPath": "sample",
          "args": [
            "sample"
          ]
        }
      ]
    }
  },
  "acp.sessions.create": {
    "methodId": "acp.sessions.create",
    "http": null,
    "status": 200,
    "body": {
      "hosted": {
        "id": "sample",
        "agentId": "sample",
        "title": "sample",
        "binaryPath": "sample",
        "cwd": "sample",
        "state": "starting",
        "startedAt": 0,
        "completedAt": 0,
        "sessionId": "sample",
        "progress": "sample",
        "progressAt": 0,
        "error": {
          "binary": "sample",
          "stage": "spawn",
          "message": "sample"
        },
        "lastRefusal": {
          "at": 0,
          "reason": "sample"
        },
        "promptCount": 0
      },
      "started": false
    }
  },
  "harnesses.list": {
    "methodId": "harnesses.list",
    "http": null,
    "status": 200,
    "body": {
      "harnesses": [
        {
          "id": "native",
          "title": "sample",
          "transport": "native",
          "available": false,
          "binaryPath": "sample",
          "setupNote": "sample"
        }
      ],
      "activeHarness": "native",
      "sessionId": "sample"
    }
  },
  "harnesses.select": {
    "methodId": "harnesses.select",
    "http": null,
    "status": 200,
    "body": {
      "sessionId": "sample",
      "harness": "native",
      "previousHarness": "native",
      "available": false,
      "binaryPath": "sample"
    }
  },
  "approvals.approve": {
    "methodId": "approvals.approve",
    "http": {
      "method": "POST",
      "path": "/api/approvals/{approvalId}/approve"
    },
    "status": 200,
    "body": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.cancel": {
    "methodId": "approvals.cancel",
    "http": {
      "method": "POST",
      "path": "/api/approvals/{approvalId}/cancel"
    },
    "status": 200,
    "body": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.claim": {
    "methodId": "approvals.claim",
    "http": {
      "method": "POST",
      "path": "/api/approvals/{approvalId}/claim"
    },
    "status": 200,
    "body": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.deny": {
    "methodId": "approvals.deny",
    "http": {
      "method": "POST",
      "path": "/api/approvals/{approvalId}/deny"
    },
    "status": 200,
    "body": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.list": {
    "methodId": "approvals.list",
    "http": {
      "method": "GET",
      "path": "/api/approvals"
    },
    "status": 200,
    "body": {
      "awaitingDecision": false,
      "mode": "ask-me",
      "lastDecision": {
        "callId": "sample",
        "toolName": "sample",
        "category": "read",
        "machineState": "check_boundary",
        "outcome": "approved",
        "reason": "boundary_judgment_input",
        "sourceLayer": "boundary",
        "persisted": false,
        "classification": "sample",
        "riskLevel": "low",
        "summary": "sample",
        "decidedAt": 0
      },
      "approvalCount": 0,
      "denialCount": 0,
      "promptCount": 0,
      "totalChecks": 0,
      "approvals": [
        {
          "id": "sample",
          "callId": "sample",
          "sessionId": "sample",
          "routeId": "sample",
          "status": "pending",
          "request": {
            "callId": "sample",
            "tool": "sample",
            "args": {},
            "category": "read",
            "analysis": {
              "classification": "sample",
              "riskLevel": "low",
              "summary": "sample",
              "reasons": [
                "sample"
              ],
              "target": "sample",
              "targetKind": "command",
              "surface": "filesystem",
              "blastRadius": "local",
              "sideEffects": [
                "sample"
              ],
              "host": "sample",
              "riskFamily": "sample",
              "reading": {
                "family": "sample",
                "stakes": "low",
                "facts": {
                  "mutates": false,
                  "outward": false,
                  "secrets": false,
                  "irreversible": false,
                  "beyondProject": false,
                  "weakensSecurity": false,
                  "obfuscated": false
                },
                "uncertain": [
                  "sample"
                ]
              }
            },
            "workingDirectory": "sample",
            "attribution": {
              "kind": "background-agent",
              "agentId": "sample",
              "template": "sample"
            },
            "rememberOptions": [
              {
                "tier": "session",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "ownerOnly": "spend-over-limit"
          },
          "createdAt": 0,
          "updatedAt": 0,
          "claimedBy": "sample",
          "claimedAt": 0,
          "resolvedAt": 0,
          "resolvedBy": "sample",
          "decision": {
            "approved": false,
            "remember": false,
            "rememberTier": "session",
            "reason": "sample",
            "modifiedArgs": {},
            "disposition": "approved",
            "argsDigest": "sample",
            "relayRequestId": "sample"
          },
          "expiresAt": 0,
          "revision": 0,
          "sequence": 0,
          "homeNode": "sample",
          "requester": {
            "kind": "in-process",
            "holds": [
              {
                "id": "sample",
                "releasedAt": 0,
                "process": "sample"
              }
            ]
          },
          "cause": "requester-left",
          "metadata": {},
          "audit": [
            {
              "id": "sample",
              "action": "created",
              "actor": "sample",
              "actorSurface": "sample",
              "actorNode": "sample",
              "createdAt": 0,
              "note": "sample",
              "relayRequestId": "sample"
            }
          ],
          "reading": {
            "ref": {
              "node": "sample",
              "id": "sample"
            },
            "revision": 0,
            "sequence": 0,
            "phase": "waiting",
            "status": "pending",
            "reason": "waiting-for-approver",
            "waitingOn": {
              "who": "owner",
              "claimedBy": "sample",
              "homeNode": "sample",
              "homeReachable": false
            },
            "deadline": {
              "expiresAt": 0,
              "remainingMs": 0
            },
            "allowedActions": [
              "claim"
            ],
            "refusedActions": [
              {
                "action": "claim",
                "code": "sample",
                "reason": "sample"
              }
            ],
            "decision": {
              "disposition": "approved",
              "by": "sample",
              "surface": "sample",
              "node": "sample",
              "at": 0,
              "cause": "requester-left"
            },
            "receipt": {
              "state": "delivered",
              "reason": "sample"
            },
            "requester": {
              "kind": "in-process",
              "principal": "sample",
              "surface": "sample",
              "mine": false
            },
            "work": {
              "state": "not-reported",
              "callId": "sample",
              "sessionId": "sample"
            },
            "next": [
              {
                "move": "wait",
                "text": "sample"
              }
            ]
          },
          "presentation": {
            "kind": "run-command",
            "mark": "ask",
            "question": "sample",
            "place": {
              "short": "sample",
              "full": "sample"
            },
            "subject": {
              "kind": "command",
              "lines": [
                "sample"
              ]
            },
            "body": "sample",
            "consequence": {
              "text": "sample",
              "withPlace": "sample",
              "tone": "plain"
            },
            "weakensSafety": false,
            "choices": [
              {
                "id": "sample",
                "label": "sample",
                "key": "sample",
                "default": false,
                "danger": false,
                "value": "sample",
                "said": "sample"
              }
            ],
            "remember": {
              "offered": false,
              "tiers": [
                {
                  "tier": "sample",
                  "label": "sample",
                  "detail": "sample"
                }
              ],
              "why": "sample"
            },
            "typeToRefuse": false,
            "countdown": {
              "verb": "sample",
              "at": 0
            },
            "origin": {
              "sessionTitle": "sample",
              "by": "sample"
            },
            "why": "sample",
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ],
            "title": "sample"
          }
        }
      ]
    }
  },
  "approvals.raise": {
    "methodId": "approvals.raise",
    "http": null,
    "status": 200,
    "body": {
      "approvalId": "sample",
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "coalesced": false,
      "decided": false,
      "holdId": "sample"
    }
  },
  "inbox.answer": {
    "methodId": "inbox.answer",
    "http": null,
    "status": 200,
    "body": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "inbox.delivery": {
    "methodId": "inbox.delivery",
    "http": null,
    "status": 200,
    "body": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "inbox.list": {
    "methodId": "inbox.list",
    "http": null,
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "kind": "approval",
          "status": "open",
          "sessionId": "sample",
          "title": "sample",
          "detail": "sample",
          "options": [
            "sample"
          ],
          "askedBy": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "answer": {
            "option": "sample",
            "text": "sample"
          },
          "answeredBy": {
            "actor": "sample",
            "surface": "sample",
            "owner": false
          },
          "closedAt": 0,
          "withdrawnReason": "sample",
          "key": "sample",
          "metadata": {},
          "delivery": {
            "state": "delivered",
            "to": "sample",
            "reason": "sample"
          },
          "revision": 0,
          "reading": {
            "ref": {
              "node": "sample",
              "id": "sample"
            },
            "revision": 0,
            "sequence": 0,
            "phase": "waiting",
            "status": "pending",
            "reason": "waiting-for-approver",
            "waitingOn": {
              "who": "owner",
              "claimedBy": "sample",
              "homeNode": "sample",
              "homeReachable": false
            },
            "deadline": {
              "expiresAt": 0,
              "remainingMs": 0
            },
            "allowedActions": [
              "claim"
            ],
            "refusedActions": [
              {
                "action": "claim",
                "code": "sample",
                "reason": "sample"
              }
            ],
            "decision": {
              "disposition": "approved",
              "by": "sample",
              "surface": "sample",
              "node": "sample",
              "at": 0,
              "cause": "requester-left"
            },
            "receipt": {
              "state": "delivered",
              "reason": "sample"
            },
            "requester": {
              "kind": "in-process",
              "principal": "sample",
              "surface": "sample",
              "mine": false
            },
            "work": {
              "state": "not-reported",
              "callId": "sample",
              "sessionId": "sample"
            },
            "next": [
              {
                "move": "wait",
                "text": "sample"
              }
            ]
          },
          "presentation": {
            "kind": "run-command",
            "mark": "ask",
            "question": "sample",
            "place": {
              "short": "sample",
              "full": "sample"
            },
            "subject": {
              "kind": "command",
              "lines": [
                "sample"
              ]
            },
            "body": "sample",
            "consequence": {
              "text": "sample",
              "withPlace": "sample",
              "tone": "plain"
            },
            "weakensSafety": false,
            "choices": [
              {
                "id": "sample",
                "label": "sample",
                "key": "sample",
                "default": false,
                "danger": false,
                "value": "sample",
                "said": "sample"
              }
            ],
            "remember": {
              "offered": false,
              "tiers": [
                {
                  "tier": "sample",
                  "label": "sample",
                  "detail": "sample"
                }
              ],
              "why": "sample"
            },
            "typeToRefuse": false,
            "countdown": {
              "verb": "sample",
              "at": 0
            },
            "origin": {
              "sessionTitle": "sample",
              "by": "sample"
            },
            "why": "sample",
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ],
            "title": "sample"
          }
        }
      ],
      "revision": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "inbox.post": {
    "methodId": "inbox.post",
    "http": null,
    "status": 200,
    "body": {
      "created": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      }
    }
  },
  "inbox.withdraw": {
    "methodId": "inbox.withdraw",
    "http": null,
    "status": 200,
    "body": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "artifacts.content.get": {
    "methodId": "artifacts.content.get",
    "http": {
      "method": "GET",
      "path": "/api/artifacts/{artifactId}/content"
    },
    "status": 200,
    "body": {
      "contentType": "sample",
      "contentLength": 0
    }
  },
  "artifacts.create": {
    "methodId": "artifacts.create",
    "http": {
      "method": "POST",
      "path": "/api/artifacts"
    },
    "status": 200,
    "body": {
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      }
    }
  },
  "artifacts.get": {
    "methodId": "artifacts.get",
    "http": {
      "method": "GET",
      "path": "/api/artifacts/{artifactId}"
    },
    "status": 200,
    "body": {
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      }
    }
  },
  "artifacts.list": {
    "methodId": "artifacts.list",
    "http": {
      "method": "GET",
      "path": "/api/artifacts"
    },
    "status": 200,
    "body": {
      "artifacts": [
        {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ]
    }
  },
  "local_auth.bootstrap.delete": {
    "methodId": "local_auth.bootstrap.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/local-auth/bootstrap-file"
    },
    "status": 200,
    "body": {
      "removed": false
    }
  },
  "local_auth.sessions.delete": {
    "methodId": "local_auth.sessions.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/local-auth/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "revoked": false
    }
  },
  "local_auth.status": {
    "methodId": "local_auth.status",
    "http": {
      "method": "GET",
      "path": "/api/local-auth"
    },
    "status": 200,
    "body": {
      "userStorePath": "sample",
      "bootstrapCredentialPath": "sample",
      "bootstrapCredentialPresent": false,
      "userCount": 0,
      "sessionCount": 0,
      "users": [
        {
          "username": "sample",
          "roles": [
            "sample"
          ],
          "scopes": [
            "sample"
          ]
        }
      ],
      "sessions": [
        {
          "id": "sample",
          "username": "sample",
          "expiresAt": 0
        }
      ]
    }
  },
  "local_auth.users.create": {
    "methodId": "local_auth.users.create",
    "http": {
      "method": "POST",
      "path": "/api/local-auth/users"
    },
    "status": 200,
    "body": {
      "user": {
        "username": "sample",
        "roles": [
          "sample"
        ],
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "local_auth.users.delete": {
    "methodId": "local_auth.users.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/local-auth/users/{username}"
    },
    "status": 200,
    "body": {
      "deleted": false
    }
  },
  "local_auth.users.password.rotate": {
    "methodId": "local_auth.users.password.rotate",
    "http": {
      "method": "POST",
      "path": "/api/local-auth/users/{username}/password"
    },
    "status": 200,
    "body": {
      "rotated": false
    }
  },
  "local_auth.users.scopes.set": {
    "methodId": "local_auth.users.scopes.set",
    "http": {
      "method": "POST",
      "path": "/api/local-auth/users/{username}/scopes"
    },
    "status": 200,
    "body": {
      "user": {
        "username": "sample",
        "roles": [
          "sample"
        ],
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "authority.status": {
    "methodId": "authority.status",
    "http": {
      "method": "GET",
      "path": "/api/authority/status"
    },
    "status": 200,
    "body": {
      "readable": false,
      "nodeId": "sample",
      "groupId": "sample",
      "revision": 0,
      "digest": "sample",
      "revocationFloor": 0,
      "kinds": [
        {
          "kind": "sample",
          "live": 0,
          "revoked": 0
        }
      ],
      "behindOn": [
        "sample"
      ],
      "behind": false,
      "userConflicts": [
        {
          "username": "sample",
          "accounts": 0,
          "madeOn": [
            "sample"
          ]
        }
      ]
    }
  },
  "automation.heartbeat.list": {
    "methodId": "automation.heartbeat.list",
    "http": {
      "method": "GET",
      "path": "/api/automation/heartbeat"
    },
    "status": 200,
    "body": {
      "pending": [
        {
          "jobId": "sample",
          "jobName": "sample",
          "trigger": "scheduled",
          "dueRun": false,
          "attempt": 0,
          "queuedAt": 0,
          "reason": "sample"
        }
      ]
    }
  },
  "automation.heartbeat.run": {
    "methodId": "automation.heartbeat.run",
    "http": {
      "method": "POST",
      "path": "/api/automation/heartbeat"
    },
    "status": 200,
    "body": {
      "processed": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "failed": [
        {
          "jobId": "sample",
          "error": "sample"
        }
      ],
      "pending": [
        {
          "jobId": "sample",
          "jobName": "sample",
          "trigger": "scheduled",
          "dueRun": false,
          "attempt": 0,
          "queuedAt": 0,
          "reason": "sample"
        }
      ],
      "checkedAt": 0
    }
  },
  "automation.integration.snapshot": {
    "methodId": "automation.integration.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/automation"
    },
    "status": 200,
    "body": {
      "totals": {
        "jobs": 0,
        "enabled": 0,
        "paused": 0,
        "runs": 0
      },
      "jobs": [
        {
          "id": "sample",
          "name": "sample",
          "enabled": false,
          "status": "enabled",
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "runCount": 0,
          "failureCount": 0
        }
      ],
      "recentRuns": [
        {
          "id": "sample",
          "jobId": "sample",
          "status": "sample",
          "trigger": "sample",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "agentId": "sample",
          "error": "sample"
        }
      ]
    }
  },
  "automation.jobs.create": {
    "methodId": "automation.jobs.create",
    "http": {
      "method": "POST",
      "path": "/api/automation/jobs"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.jobs.delete": {
    "methodId": "automation.jobs.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/automation/jobs/{jobId}"
    },
    "status": 200,
    "body": {
      "removed": false,
      "id": "sample"
    }
  },
  "automation.jobs.disable": {
    "methodId": "automation.jobs.disable",
    "http": {
      "method": "POST",
      "path": "/api/automation/jobs/{jobId}/disable"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.jobs.enable": {
    "methodId": "automation.jobs.enable",
    "http": {
      "method": "POST",
      "path": "/api/automation/jobs/{jobId}/enable"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.jobs.list": {
    "methodId": "automation.jobs.list",
    "http": {
      "method": "GET",
      "path": "/api/automation/jobs"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "jobs": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "emptyState": {
        "title": "sample",
        "body": "sample"
      }
    }
  },
  "automation.jobs.run": {
    "methodId": "automation.jobs.run",
    "http": {
      "method": "POST",
      "path": "/api/automation/jobs/{jobId}/run"
    },
    "status": 200,
    "body": {
      "jobId": "sample",
      "runId": "sample",
      "agentId": "sample",
      "status": "sample"
    }
  },
  "automation.jobs.update": {
    "methodId": "automation.jobs.update",
    "http": {
      "method": "PATCH",
      "path": "/api/automation/jobs/{jobId}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.runs.cancel": {
    "methodId": "automation.runs.cancel",
    "http": {
      "method": "POST",
      "path": "/api/automation/runs/{runId}/cancel"
    },
    "status": 200,
    "body": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      }
    }
  },
  "automation.runs.get": {
    "methodId": "automation.runs.get",
    "http": {
      "method": "GET",
      "path": "/api/automation/runs/{runId}"
    },
    "status": 200,
    "body": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      },
      "deliveries": [
        {
          "id": "sample",
          "runId": "sample",
          "jobId": "sample",
          "target": {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          },
          "status": "pending",
          "startedAt": 0,
          "endedAt": 0,
          "error": "sample",
          "responseId": "sample"
        }
      ]
    }
  },
  "automation.runs.list": {
    "methodId": "automation.runs.list",
    "http": {
      "method": "GET",
      "path": "/api/automation/runs"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "automation.runs.retry": {
    "methodId": "automation.runs.retry",
    "http": {
      "method": "POST",
      "path": "/api/automation/runs/{runId}/retry"
    },
    "status": 200,
    "body": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      }
    }
  },
  "automation.schedules.create": {
    "methodId": "automation.schedules.create",
    "http": {
      "method": "POST",
      "path": "/api/automation/schedules"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.schedules.delete": {
    "methodId": "automation.schedules.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/automation/schedules/{scheduleId}"
    },
    "status": 200,
    "body": {
      "removed": false,
      "id": "sample"
    }
  },
  "automation.schedules.list": {
    "methodId": "automation.schedules.list",
    "http": {
      "method": "GET",
      "path": "/api/automation/schedules"
    },
    "status": 200,
    "body": {
      "jobs": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "defaultTimezone": "sample"
    }
  },
  "automation.schedules.pause": {
    "methodId": "automation.schedules.pause",
    "http": {
      "method": "POST",
      "path": "/api/automation/schedules/{scheduleId}/pause"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.schedules.preview": {
    "methodId": "automation.schedules.preview",
    "http": null,
    "status": 200,
    "body": {
      "summary": "sample",
      "input": {}
    }
  },
  "automation.schedules.resume": {
    "methodId": "automation.schedules.resume",
    "http": {
      "method": "POST",
      "path": "/api/automation/schedules/{scheduleId}/resume"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.schedules.run": {
    "methodId": "automation.schedules.run",
    "http": {
      "method": "POST",
      "path": "/api/automation/schedules/{scheduleId}/run"
    },
    "status": 200,
    "body": {
      "jobId": "sample",
      "runId": "sample",
      "agentId": "sample",
      "status": "sample"
    }
  },
  "batch.jobs.cancel": {
    "methodId": "batch.jobs.cancel",
    "http": {
      "method": "POST",
      "path": "/api/batch/jobs/{jobId}/cancel"
    },
    "status": 200,
    "body": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.create": {
    "methodId": "batch.jobs.create",
    "http": {
      "method": "POST",
      "path": "/api/batch/jobs"
    },
    "status": 200,
    "body": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.get": {
    "methodId": "batch.jobs.get",
    "http": {
      "method": "GET",
      "path": "/api/batch/jobs/{jobId}"
    },
    "status": 200,
    "body": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.list": {
    "methodId": "batch.jobs.list",
    "http": {
      "method": "GET",
      "path": "/api/batch/jobs"
    },
    "status": 200,
    "body": {
      "jobs": [
        {
          "id": "sample",
          "provider": "sample",
          "model": "sample",
          "status": "queued",
          "createdAt": 0,
          "updatedAt": 0,
          "request": {},
          "source": {
            "kind": "sample",
            "id": "sample"
          },
          "metadata": {},
          "attempts": 0,
          "providerBatchId": "sample",
          "providerBatchStatus": "sample",
          "submittedAt": 0,
          "completedAt": 0,
          "result": {},
          "error": {
            "message": "sample",
            "code": "sample"
          }
        }
      ]
    }
  },
  "batch.providerBatches.cancel": {
    "methodId": "batch.providerBatches.cancel",
    "http": {
      "method": "POST",
      "path": "/api/batch/provider-batches/{providerBatchId}/cancel"
    },
    "status": 200,
    "body": {
      "providerBatchId": "sample",
      "providerStatus": "queued",
      "jobs": [
        {
          "id": "sample",
          "provider": "sample",
          "model": "sample",
          "status": "queued",
          "createdAt": 0,
          "updatedAt": 0,
          "request": {},
          "source": {
            "kind": "sample",
            "id": "sample"
          },
          "metadata": {},
          "attempts": 0,
          "providerBatchId": "sample",
          "providerBatchStatus": "sample",
          "submittedAt": 0,
          "completedAt": 0,
          "result": {},
          "error": {
            "message": "sample",
            "code": "sample"
          }
        }
      ]
    }
  },
  "batch.run": {
    "methodId": "batch.run",
    "http": {
      "method": "POST",
      "path": "/api/batch/tick"
    },
    "status": 200,
    "body": {
      "submittedProviderBatches": 0,
      "submittedJobs": 0,
      "polledProviderBatches": 0,
      "completedJobs": 0,
      "failedJobs": 0
    }
  },
  "batch.runtime.get": {
    "methodId": "batch.runtime.get",
    "http": {
      "method": "GET",
      "path": "/api/batch/runtime"
    },
    "status": 200,
    "body": {
      "mode": "off",
      "fallback": "live",
      "queueBackend": "local",
      "cloudflare": {
        "enabled": false,
        "freeTierMode": false,
        "accountId": "sample",
        "workerName": "sample",
        "workerBaseUrl": "sample",
        "daemonBaseUrl": "sample",
        "queueName": "sample",
        "deadLetterQueueName": "sample",
        "maxQueueOpsPerDay": 0
      },
      "limits": {
        "tickIntervalMs": 0,
        "maxDelayMs": 0,
        "maxJobsPerProviderBatch": 0,
        "maxQueuePayloadBytes": 0,
        "maxQueueMessagesPerDay": 0
      },
      "supportedProviders": [
        "sample"
      ]
    }
  },
  "browser.click": {
    "methodId": "browser.click",
    "http": {
      "method": "POST",
      "path": "/api/browser/click"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "clicked": {},
      "urlBefore": "sample",
      "navigated": false,
      "next": "sample"
    }
  },
  "browser.extract": {
    "methodId": "browser.extract",
    "http": {
      "method": "POST",
      "path": "/api/browser/extract"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "matched": 0,
      "returned": 0,
      "note": "sample",
      "data": {
        "trust": "sample",
        "surface": "sample",
        "origin": "sample",
        "retrievedAt": "sample",
        "text": "sample",
        "truncated": false,
        "rule": "sample"
      }
    }
  },
  "browser.history.back": {
    "methodId": "browser.history.back",
    "http": {
      "method": "POST",
      "path": "/api/browser/history/back"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "moved": false
    }
  },
  "browser.history.forward": {
    "methodId": "browser.history.forward",
    "http": {
      "method": "POST",
      "path": "/api/browser/history/forward"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "moved": false
    }
  },
  "browser.navigate": {
    "methodId": "browser.navigate",
    "http": {
      "method": "POST",
      "path": "/api/browser/navigate"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "httpStatus": 0,
      "setup": "sample",
      "next": "sample"
    }
  },
  "browser.press": {
    "methodId": "browser.press",
    "http": {
      "method": "POST",
      "path": "/api/browser/press"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "pressed": "sample",
      "on": {}
    }
  },
  "browser.provision": {
    "methodId": "browser.provision",
    "http": {
      "method": "POST",
      "path": "/api/browser/provision"
    },
    "status": 200,
    "body": {
      "provision": {}
    }
  },
  "browser.readText": {
    "methodId": "browser.readText",
    "http": {
      "method": "POST",
      "path": "/api/browser/read-text"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "content": {
        "trust": "sample",
        "surface": "sample",
        "origin": "sample",
        "retrievedAt": "sample",
        "text": "sample",
        "truncated": false,
        "rule": "sample"
      },
      "truncated": false
    }
  },
  "browser.screenshot": {
    "methodId": "browser.screenshot",
    "http": {
      "method": "POST",
      "path": "/api/browser/screenshot"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "path": "sample",
      "bytes": 0,
      "next": "sample"
    }
  },
  "browser.scroll": {
    "methodId": "browser.scroll",
    "http": {
      "method": "POST",
      "path": "/api/browser/scroll"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "scrolledBy": 0,
      "scrolledTo": {},
      "scrollY": 0,
      "scrollHeight": 0
    }
  },
  "browser.select": {
    "methodId": "browser.select",
    "http": {
      "method": "POST",
      "path": "/api/browser/select"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "selectedIn": {},
      "selected": [
        "sample"
      ]
    }
  },
  "browser.sessions.attach": {
    "methodId": "browser.sessions.attach",
    "http": {
      "method": "POST",
      "path": "/api/browser/sessions/attach"
    },
    "status": 200,
    "body": {
      "session": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ],
      "note": "sample"
    }
  },
  "browser.sessions.close": {
    "methodId": "browser.sessions.close",
    "http": {
      "method": "POST",
      "path": "/api/browser/sessions/close"
    },
    "status": 200,
    "body": {
      "closed": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      }
    }
  },
  "browser.sessions.launch": {
    "methodId": "browser.sessions.launch",
    "http": {
      "method": "POST",
      "path": "/api/browser/sessions/launch"
    },
    "status": 200,
    "body": {
      "session": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "setup": "sample",
      "note": "sample"
    }
  },
  "browser.sessions.list": {
    "methodId": "browser.sessions.list",
    "http": {
      "method": "GET",
      "path": "/api/browser/sessions"
    },
    "status": 200,
    "body": {
      "sessions": [
        {
          "sessionId": "sample",
          "origin": "sample",
          "profileDirectory": "sample",
          "cdpEndpoint": "sample",
          "executablePath": "sample",
          "source": "sample",
          "headless": false,
          "startedAt": "sample",
          "pageCount": 0,
          "activePageId": "sample",
          "closableByAgent": false
        }
      ]
    }
  },
  "browser.sessions.release": {
    "methodId": "browser.sessions.release",
    "http": {
      "method": "POST",
      "path": "/api/browser/sessions/release"
    },
    "status": 200,
    "body": {
      "released": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "note": "sample"
    }
  },
  "browser.snapshot": {
    "methodId": "browser.snapshot",
    "http": {
      "method": "POST",
      "path": "/api/browser/snapshot"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "contentTrust": "sample",
      "origin": "sample",
      "rule": "sample",
      "snapshotId": "sample",
      "elementCount": 0,
      "truncated": false,
      "elements": [
        {
          "ref": "sample",
          "role": "sample",
          "name": "sample",
          "value": "sample",
          "disabled": false,
          "checked": false
        }
      ]
    }
  },
  "browser.status": {
    "methodId": "browser.status",
    "http": {
      "method": "GET",
      "path": "/api/browser/status"
    },
    "status": 200,
    "body": {
      "browserAvailable": false,
      "binarySource": "sample",
      "executablePath": "sample",
      "driverVersion": "sample",
      "browsersPath": "sample",
      "displayAvailable": false,
      "defaultMode": "sample",
      "sessions": [
        {
          "sessionId": "sample",
          "origin": "sample",
          "profileDirectory": "sample",
          "cdpEndpoint": "sample",
          "executablePath": "sample",
          "source": "sample",
          "headless": false,
          "startedAt": "sample",
          "pageCount": 0,
          "activePageId": "sample",
          "closableByAgent": false
        }
      ],
      "provisionSteps": [
        {}
      ],
      "problem": "sample",
      "fix": "sample"
    }
  },
  "browser.tabs.close": {
    "methodId": "browser.tabs.close",
    "http": {
      "method": "POST",
      "path": "/api/browser/tabs/close"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "closedPageId": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.create": {
    "methodId": "browser.tabs.create",
    "http": {
      "method": "POST",
      "path": "/api/browser/tabs"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.list": {
    "methodId": "browser.tabs.list",
    "http": {
      "method": "GET",
      "path": "/api/browser/tabs"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.switch": {
    "methodId": "browser.tabs.switch",
    "http": {
      "method": "POST",
      "path": "/api/browser/tabs/switch"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "activePageId": "sample"
    }
  },
  "browser.type": {
    "methodId": "browser.type",
    "http": {
      "method": "POST",
      "path": "/api/browser/type"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "typedInto": {},
      "submitted": false
    }
  },
  "browser.waitFor": {
    "methodId": "browser.waitFor",
    "http": {
      "method": "POST",
      "path": "/api/browser/wait-for"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "waitedFor": {},
      "found": false
    }
  },
  "calendar.calendars.list": {
    "methodId": "calendar.calendars.list",
    "http": {
      "method": "GET",
      "path": "/api/calendar/calendars"
    },
    "status": 200,
    "body": {
      "calendars": [
        {
          "calendarId": "sample",
          "displayName": "sample"
        }
      ]
    }
  },
  "calendar.events.create": {
    "methodId": "calendar.events.create",
    "http": {
      "method": "POST",
      "path": "/api/calendar/events"
    },
    "status": 200,
    "body": {
      "eventId": "sample",
      "uid": "sample",
      "createdAt": "sample"
    }
  },
  "calendar.events.delete": {
    "methodId": "calendar.events.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/calendar/events/{eventId}"
    },
    "status": 200,
    "body": {
      "eventId": "sample",
      "deleted": false
    }
  },
  "calendar.events.get": {
    "methodId": "calendar.events.get",
    "http": {
      "method": "GET",
      "path": "/api/calendar/events/{eventId}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "uid": "sample",
      "title": "sample",
      "start": "sample",
      "end": "sample",
      "allDay": false,
      "location": "sample",
      "description": "sample",
      "attendees": [
        "sample"
      ],
      "recurrence": "sample",
      "revision": "sample",
      "cancelled": false
    }
  },
  "calendar.events.list": {
    "methodId": "calendar.events.list",
    "http": {
      "method": "GET",
      "path": "/api/calendar/events"
    },
    "status": 200,
    "body": {
      "events": [
        {
          "id": "sample",
          "title": "sample",
          "start": "sample",
          "end": "sample",
          "allDay": false,
          "location": "sample",
          "description": "sample",
          "attendees": [
            "sample"
          ],
          "seriesId": "sample"
        }
      ],
      "more": false
    }
  },
  "calendar.events.update": {
    "methodId": "calendar.events.update",
    "http": {
      "method": "PATCH",
      "path": "/api/calendar/events/{eventId}"
    },
    "status": 200,
    "body": {
      "eventId": "sample",
      "updatedAt": "sample"
    }
  },
  "calendar.ics.export": {
    "methodId": "calendar.ics.export",
    "http": {
      "method": "GET",
      "path": "/api/calendar/ics/export"
    },
    "status": 200,
    "body": {
      "icsContent": "sample",
      "eventCount": 0,
      "more": false
    }
  },
  "calendar.ics.import": {
    "methodId": "calendar.ics.import",
    "http": {
      "method": "POST",
      "path": "/api/calendar/ics/import"
    },
    "status": 200,
    "body": {
      "imported": 0,
      "eventIds": [
        "sample"
      ],
      "errors": [
        "sample"
      ],
      "attendeesLeftOff": [
        {
          "eventId": "sample",
          "title": "sample",
          "attendees": [
            "sample"
          ],
          "next": "sample"
        }
      ]
    }
  },
  "capabilities.find": {
    "methodId": "capabilities.find",
    "http": null,
    "status": 200,
    "body": {
      "need": "sample",
      "group": "conversation",
      "groupChosenBy": "decision",
      "capabilities": [
        {
          "id": "sample",
          "does": "sample",
          "group": "conversation",
          "runsIn": "daemon",
          "repeat": "safe",
          "inputs": [
            {
              "name": "sample",
              "kind": "sample",
              "required": false,
              "about": "sample",
              "choices": [
                "sample"
              ],
              "default": "sample"
            }
          ],
          "risk": "sample"
        }
      ]
    }
  },
  "capabilities.list": {
    "methodId": "capabilities.list",
    "http": null,
    "status": 200,
    "body": {
      "capabilities": [
        {
          "id": "sample",
          "group": "conversation",
          "runsIn": "daemon",
          "repeat": "safe",
          "command": "sample",
          "commandTitle": "sample",
          "actionId": "sample",
          "word": "sample",
          "label": "sample",
          "sentence": "sample",
          "done": "sample",
          "risk": "sample",
          "riskDone": "sample",
          "touches": "sample",
          "lasts": "sample",
          "ownerOnly": {},
          "undoneBy": "sample",
          "button": "sample",
          "asksItself": false,
          "stepTitles": [
            "sample"
          ],
          "reveals": {
            "label": "sample",
            "note": "sample"
          },
          "inputs": [
            {}
          ]
        }
      ]
    }
  },
  "capabilities.run": {
    "methodId": "capabilities.run",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "ok": false,
      "text": "sample",
      "detail": "sample",
      "data": {},
      "risk": "sample",
      "repeat": "safe",
      "method": "sample",
      "reveal": {
        "label": "sample",
        "note": "sample",
        "value": "sample",
        "qr": "sample"
      }
    }
  },
  "places.counts": {
    "methodId": "places.counts",
    "http": null,
    "status": 200,
    "body": {
      "places": [
        {
          "place": "sample",
          "count": 0,
          "words": "sample",
          "tone": "waiting",
          "unread": [
            "sample"
          ]
        }
      ]
    }
  },
  "channels.accounts.action.default": {
    "methodId": "channels.accounts.action.default",
    "http": {
      "method": "POST",
      "path": "/api/channels/accounts/{surface}/actions/{action}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "accountId": "sample",
      "action": "sample",
      "result": {
        "surface": "sample",
        "accountId": "sample",
        "action": "sample",
        "ok": false,
        "state": "sample",
        "authState": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "message": "sample",
        "login": {
          "kind": "sample",
          "url": "sample",
          "qr": "sample",
          "expiresAt": 0,
          "instructions": "sample"
        },
        "metadata": {},
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "channels.accounts.action.named": {
    "methodId": "channels.accounts.action.named",
    "http": {
      "method": "POST",
      "path": "/api/channels/accounts/{surface}/{accountId}/actions/{action}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "accountId": "sample",
      "action": "sample",
      "result": {
        "surface": "sample",
        "accountId": "sample",
        "action": "sample",
        "ok": false,
        "state": "sample",
        "authState": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "message": "sample",
        "login": {
          "kind": "sample",
          "url": "sample",
          "qr": "sample",
          "expiresAt": 0,
          "instructions": "sample"
        },
        "metadata": {},
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "channels.accounts.get": {
    "methodId": "channels.accounts.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/accounts/{surface}/{accountId}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "surface": "sample",
      "label": "sample",
      "enabled": false,
      "configured": false,
      "linked": false,
      "state": "sample",
      "authState": "sample",
      "accountId": "sample",
      "workspaceId": "sample",
      "secrets": [
        {
          "field": "sample",
          "label": "sample",
          "configured": false,
          "resolved": false,
          "source": "sample"
        }
      ],
      "actions": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "available": false
        }
      ],
      "metadata": {}
    }
  },
  "channels.accounts.list": {
    "methodId": "channels.accounts.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/accounts"
    },
    "status": 200,
    "body": {
      "accounts": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "channels.accounts.surface.list": {
    "methodId": "channels.accounts.surface.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/accounts/{surface}"
    },
    "status": 200,
    "body": {
      "accounts": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "channels.actions.invoke": {
    "methodId": "channels.actions.invoke",
    "http": {
      "method": "POST",
      "path": "/api/channels/actions/{surface}/{actionId}"
    },
    "status": 200,
    "body": {
      "actionId": "sample",
      "surface": "sample",
      "result": {}
    }
  },
  "channels.actions.list": {
    "methodId": "channels.actions.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/actions"
    },
    "status": 200,
    "body": {
      "actions": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.actions.surface.list": {
    "methodId": "channels.actions.surface.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/actions/{surface}"
    },
    "status": 200,
    "body": {
      "actions": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.agent_tools.list": {
    "methodId": "channels.agent_tools.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/agent-tools"
    },
    "status": 200,
    "body": {
      "tools": [
        {
          "name": "sample",
          "description": "sample",
          "parameters": {},
          "sideEffects": [
            "sample"
          ],
          "concurrency": "sample",
          "supportsProgress": false,
          "supportsStreamingOutput": false
        }
      ]
    }
  },
  "channels.agent_tools.surface.list": {
    "methodId": "channels.agent_tools.surface.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/agent-tools/{surface}"
    },
    "status": 200,
    "body": {
      "tools": [
        {
          "name": "sample",
          "description": "sample",
          "parameters": {},
          "sideEffects": [
            "sample"
          ],
          "concurrency": "sample",
          "supportsProgress": false,
          "supportsStreamingOutput": false
        }
      ]
    }
  },
  "channels.allowlist.edit": {
    "methodId": "channels.allowlist.edit",
    "http": {
      "method": "POST",
      "path": "/api/channels/allowlist/{surface}/edit"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "updatedPolicy": {
        "surface": "sample",
        "enabled": false,
        "requireMention": false,
        "allowDirectMessages": false,
        "allowGroupMessages": false,
        "allowThreadMessages": false,
        "dmPolicy": "sample",
        "groupPolicy": "sample",
        "allowTextCommandsWithoutMention": false,
        "allowlistUserIds": [
          "sample"
        ],
        "allowlistChannelIds": [
          "sample"
        ],
        "allowlistGroupIds": [
          "sample"
        ],
        "allowedCommands": [
          "sample"
        ],
        "groupPolicies": [
          {
            "id": "sample",
            "label": "sample",
            "groupId": "sample",
            "channelId": "sample",
            "workspaceId": "sample",
            "requireMention": false,
            "allowGroupMessages": false,
            "allowThreadMessages": false,
            "allowTextCommandsWithoutMention": false,
            "allowlistUserIds": [
              "sample"
            ],
            "allowlistChannelIds": [
              "sample"
            ],
            "allowlistGroupIds": [
              "sample"
            ],
            "allowedCommands": [
              "sample"
            ],
            "metadata": {}
          }
        ],
        "open": false,
        "project": "sample",
        "updatedAt": 0,
        "metadata": {}
      },
      "resolution": {
        "surface": "sample",
        "resolved": [
          {
            "kind": "sample",
            "input": "sample",
            "id": "sample",
            "label": "sample",
            "metadata": {}
          }
        ],
        "unresolved": [
          "sample"
        ],
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "channels.allowlist.resolve": {
    "methodId": "channels.allowlist.resolve",
    "http": {
      "method": "POST",
      "path": "/api/channels/allowlist/{surface}/resolve"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "resolved": [
        {
          "kind": "sample",
          "input": "sample",
          "id": "sample",
          "label": "sample",
          "metadata": {}
        }
      ],
      "unresolved": [
        "sample"
      ],
      "metadata": {}
    }
  },
  "channels.authorize": {
    "methodId": "channels.authorize",
    "http": {
      "method": "POST",
      "path": "/api/channels/authorize/{surface}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "result": {
        "allowed": false,
        "reason": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "actionAvailable": false,
        "metadata": {}
      }
    }
  },
  "channels.capabilities.list": {
    "methodId": "channels.capabilities.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/capabilities"
    },
    "status": 200,
    "body": {
      "capabilities": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "scope": "sample",
          "supported": false,
          "detail": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.capabilities.surface.list": {
    "methodId": "channels.capabilities.surface.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/capabilities/{surface}"
    },
    "status": 200,
    "body": {
      "capabilities": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "scope": "sample",
          "supported": false,
          "detail": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.directory.query": {
    "methodId": "channels.directory.query",
    "http": {
      "method": "GET",
      "path": "/api/channels/directory/{surface}"
    },
    "status": 200,
    "body": {
      "entries": [
        {
          "id": "sample",
          "surface": "sample",
          "kind": "sample",
          "label": "sample",
          "handle": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "groupId": "sample",
          "threadId": "sample",
          "parentId": "sample",
          "memberCount": 0,
          "memberIds": [
            "sample"
          ],
          "aliases": [
            "sample"
          ],
          "isSelf": false,
          "isDirect": false,
          "isGroupConversation": false,
          "searchText": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.doctor.get": {
    "methodId": "channels.doctor.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/doctor/{surface}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "accountId": "sample",
      "state": "sample",
      "runtime": {
        "observable": false,
        "running": false,
        "reason": "sample",
        "lastError": "sample",
        "observedAt": 0
      },
      "summary": "sample",
      "checkedAt": 0,
      "checks": [
        {
          "id": "sample",
          "label": "sample",
          "status": "sample",
          "detail": "sample",
          "repairActionId": "sample",
          "metadata": {}
        }
      ],
      "repairActions": [
        {
          "id": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ],
      "metadata": {}
    }
  },
  "channels.drafts.delete": {
    "methodId": "channels.drafts.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/channels/drafts/{draftId}"
    },
    "status": 200,
    "body": {
      "deleted": false,
      "draftId": "sample"
    }
  },
  "channels.drafts.get": {
    "methodId": "channels.drafts.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/drafts/{draftId}"
    },
    "status": 200,
    "body": {
      "wireReference": "sample",
      "version": 0,
      "id": "sample",
      "createdAt": "sample",
      "updatedAt": "sample",
      "status": "sample",
      "title": "sample",
      "message": "sample",
      "channel": "sample",
      "route": "sample",
      "webhook": "sample",
      "link": "sample",
      "tags": [
        "sample"
      ],
      "sentResponseId": "sample",
      "sendError": "sample",
      "notFound": false
    }
  },
  "channels.drafts.list": {
    "methodId": "channels.drafts.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/drafts"
    },
    "status": 200,
    "body": {
      "drafts": [
        {
          "wireReference": "sample",
          "version": 0,
          "id": "sample",
          "createdAt": "sample",
          "updatedAt": "sample",
          "status": "sample",
          "title": "sample",
          "message": "sample",
          "channel": "sample",
          "route": "sample",
          "webhook": "sample",
          "link": "sample",
          "tags": [
            "sample"
          ],
          "sentResponseId": "sample",
          "sendError": "sample"
        }
      ],
      "total": 0
    }
  },
  "channels.drafts.save": {
    "methodId": "channels.drafts.save",
    "http": {
      "method": "POST",
      "path": "/api/channels/drafts"
    },
    "status": 200,
    "body": {
      "draft": {
        "wireReference": "sample",
        "version": 0,
        "id": "sample",
        "createdAt": "sample",
        "updatedAt": "sample",
        "status": "sample",
        "title": "sample",
        "message": "sample",
        "channel": "sample",
        "route": "sample",
        "webhook": "sample",
        "link": "sample",
        "tags": [
          "sample"
        ],
        "sentResponseId": "sample",
        "sendError": "sample"
      },
      "created": false
    }
  },
  "channels.inbox.applyLabels": {
    "methodId": "channels.inbox.applyLabels",
    "http": {
      "method": "POST",
      "path": "/api/channels/inbox/labels"
    },
    "status": 200,
    "body": {
      "results": [
        {
          "itemId": "sample",
          "state": "sample",
          "applied": [
            "sample"
          ],
          "effects": [
            {
              "tag": "sample",
              "action": "sample",
              "outcome": "sample",
              "reason": "sample"
            }
          ],
          "reason": "sample",
          "changedDuringWrite": false
        }
      ],
      "applied": 0,
      "refused": 0,
      "failed": 0
    }
  },
  "channels.inbox.list": {
    "methodId": "channels.inbox.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/inbox"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "provider": "sample",
          "kind": "sample",
          "from": "sample",
          "fromAddress": "sample",
          "subject": "sample",
          "bodyPreview": "sample",
          "receivedAt": 0,
          "unread": false,
          "routeId": "sample",
          "threadId": "sample",
          "attachmentCount": 0,
          "triageScore": 0,
          "triageLabel": "sample",
          "triageTags": [
            "sample"
          ],
          "screening": "screened",
          "screeningReason": "sample"
        }
      ],
      "total": 0,
      "truncated": false,
      "hasMore": false,
      "cursor": "sample",
      "nextCursor": "sample",
      "providers": [
        {
          "provider": "sample",
          "state": "sample",
          "itemCount": 0,
          "storedCount": 0,
          "configured": false,
          "lastSyncAt": 0,
          "syncing": false,
          "error": "sample",
          "mailboxHistory": {
            "source": "sample",
            "kind": "sample",
            "skippedOlderMessages": 0,
            "uidValidity": 0,
            "lowerBoundUid": 0,
            "pendingMessages": 0
          },
          "mailboxProgress": {
            "uidValidity": 0,
            "pendingMessages": 0
          },
          "mailboxScope": "sample",
          "skippedMessages": [
            {
              "uid": 0,
              "messageId": "sample",
              "reason": "sample"
            }
          ],
          "triage": {
            "state": "sample",
            "reason": "sample",
            "next": [
              "sample"
            ]
          }
        }
      ],
      "partial": false
    }
  },
  "channels.inbox.triage": {
    "methodId": "channels.inbox.triage",
    "http": {
      "method": "POST",
      "path": "/api/channels/inbox/triage"
    },
    "status": 200,
    "body": {
      "receipts": [
        {
          "id": "sample",
          "status": "sample",
          "label": "sample",
          "score": 0,
          "tags": [
            "sample"
          ],
          "reason": "sample",
          "battery": "sample",
          "batteryVersion": 0
        }
      ],
      "total": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "channels.lifecycle.get": {
    "methodId": "channels.lifecycle.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/lifecycle/{surface}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "accountId": "sample",
      "currentVersion": 0,
      "targetVersion": 0,
      "metadata": {}
    }
  },
  "channels.policies.audit": {
    "methodId": "channels.policies.audit",
    "http": {
      "method": "GET",
      "path": "/api/channels/policies/audit"
    },
    "status": 200,
    "body": {
      "audit": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "allowed": false,
          "reason": "sample",
          "userId": "sample",
          "channelId": "sample",
          "groupId": "sample",
          "threadId": "sample",
          "conversationKind": "sample",
          "matchedGroupPolicyId": "sample",
          "text": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.policies.list": {
    "methodId": "channels.policies.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/policies"
    },
    "status": 200,
    "body": {
      "policies": [
        {
          "surface": "sample",
          "enabled": false,
          "requireMention": false,
          "allowDirectMessages": false,
          "allowGroupMessages": false,
          "allowThreadMessages": false,
          "dmPolicy": "sample",
          "groupPolicy": "sample",
          "allowTextCommandsWithoutMention": false,
          "allowlistUserIds": [
            "sample"
          ],
          "allowlistChannelIds": [
            "sample"
          ],
          "allowlistGroupIds": [
            "sample"
          ],
          "allowedCommands": [
            "sample"
          ],
          "groupPolicies": [
            {
              "id": "sample",
              "label": "sample",
              "groupId": "sample",
              "channelId": "sample",
              "workspaceId": "sample",
              "requireMention": false,
              "allowGroupMessages": false,
              "allowThreadMessages": false,
              "allowTextCommandsWithoutMention": false,
              "allowlistUserIds": [
                "sample"
              ],
              "allowlistChannelIds": [
                "sample"
              ],
              "allowlistGroupIds": [
                "sample"
              ],
              "allowedCommands": [
                "sample"
              ],
              "metadata": {}
            }
          ],
          "open": false,
          "project": "sample",
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "channels.policies.update": {
    "methodId": "channels.policies.update",
    "http": {
      "method": "POST",
      "path": "/api/channels/policies/{surface}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "enabled": false,
      "requireMention": false,
      "allowDirectMessages": false,
      "allowGroupMessages": false,
      "allowThreadMessages": false,
      "dmPolicy": "sample",
      "groupPolicy": "sample",
      "allowTextCommandsWithoutMention": false,
      "allowlistUserIds": [
        "sample"
      ],
      "allowlistChannelIds": [
        "sample"
      ],
      "allowlistGroupIds": [
        "sample"
      ],
      "allowedCommands": [
        "sample"
      ],
      "groupPolicies": [
        {
          "id": "sample",
          "label": "sample",
          "groupId": "sample",
          "channelId": "sample",
          "workspaceId": "sample",
          "requireMention": false,
          "allowGroupMessages": false,
          "allowThreadMessages": false,
          "allowTextCommandsWithoutMention": false,
          "allowlistUserIds": [
            "sample"
          ],
          "allowlistChannelIds": [
            "sample"
          ],
          "allowlistGroupIds": [
            "sample"
          ],
          "allowedCommands": [
            "sample"
          ],
          "metadata": {}
        }
      ],
      "open": false,
      "project": "sample",
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "channels.profiles.delete": {
    "methodId": "channels.profiles.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/channels/profiles/{surfaceKind}"
    },
    "status": 200,
    "body": {
      "surfaceKind": "sample",
      "channelId": "sample",
      "deleted": false
    }
  },
  "channels.profiles.get": {
    "methodId": "channels.profiles.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/profiles/{surfaceKind}"
    },
    "status": 200,
    "body": {
      "binding": {
        "id": "sample",
        "surfaceKind": "sample",
        "channelId": "sample",
        "model": "sample",
        "provider": "sample",
        "permissionMode": "ask-me",
        "updatedAt": 0,
        "metadata": {},
        "invalid": {
          "field": "permissionMode",
          "value": "sample",
          "reason": "sample"
        }
      },
      "effective": {
        "profile": {
          "model": "sample",
          "provider": "sample",
          "permissionMode": "ask-me"
        },
        "sources": {
          "model": "sample",
          "provider": "sample",
          "permissionMode": "sample"
        }
      }
    }
  },
  "channels.profiles.list": {
    "methodId": "channels.profiles.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/profiles"
    },
    "status": 200,
    "body": {
      "bindings": [
        {
          "id": "sample",
          "surfaceKind": "sample",
          "channelId": "sample",
          "model": "sample",
          "provider": "sample",
          "permissionMode": "ask-me",
          "updatedAt": 0,
          "metadata": {},
          "invalid": {
            "field": "permissionMode",
            "value": "sample",
            "reason": "sample"
          }
        }
      ]
    }
  },
  "channels.profiles.set": {
    "methodId": "channels.profiles.set",
    "http": {
      "method": "POST",
      "path": "/api/channels/profiles"
    },
    "status": 200,
    "body": {
      "binding": {
        "id": "sample",
        "surfaceKind": "sample",
        "channelId": "sample",
        "model": "sample",
        "provider": "sample",
        "permissionMode": "ask-me",
        "updatedAt": 0,
        "metadata": {},
        "invalid": {
          "field": "permissionMode",
          "value": "sample",
          "reason": "sample"
        }
      }
    }
  },
  "channels.repairs.list": {
    "methodId": "channels.repairs.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/repair-actions/{surface}"
    },
    "status": 200,
    "body": {
      "actions": [
        {
          "id": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.routing.assign": {
    "methodId": "channels.routing.assign",
    "http": {
      "method": "POST",
      "path": "/api/channels/routing"
    },
    "status": 200,
    "body": {
      "assignmentId": "sample",
      "channelId": "sample",
      "surfaceKind": "sample",
      "routeId": "sample",
      "profileId": "sample",
      "label": "sample",
      "createdAt": "sample",
      "updatedAt": "sample"
    }
  },
  "channels.routing.delete": {
    "methodId": "channels.routing.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/channels/routing/{assignmentId}"
    },
    "status": 200,
    "body": {
      "deleted": false,
      "assignmentId": "sample"
    }
  },
  "channels.routing.list": {
    "methodId": "channels.routing.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/routing"
    },
    "status": 200,
    "body": {
      "routes": [
        {
          "id": "sample",
          "createdAt": "sample",
          "updatedAt": "sample",
          "surfaceKind": "sample",
          "routeId": "sample",
          "profileId": "sample",
          "label": "sample"
        }
      ],
      "total": 0
    }
  },
  "channels.setup.get": {
    "methodId": "channels.setup.get",
    "http": {
      "method": "GET",
      "path": "/api/channels/setup/{surface}"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "version": 0,
      "label": "sample",
      "setupMode": "sample",
      "description": "sample",
      "fields": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "required": false,
          "detail": "sample",
          "placeholder": "sample",
          "configKey": "sample",
          "secretTargetId": "sample",
          "defaultValue": "sample",
          "options": [
            {
              "value": "sample",
              "label": "sample"
            }
          ],
          "metadata": {}
        }
      ],
      "secretTargets": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "required": false,
          "supports": [
            "sample"
          ],
          "serviceName": "sample",
          "serviceField": "sample",
          "envKeys": [
            "sample"
          ],
          "configKeys": [
            "sample"
          ],
          "detail": "sample",
          "metadata": {}
        }
      ],
      "externalSteps": [
        "sample"
      ],
      "metadata": {}
    }
  },
  "channels.status": {
    "methodId": "channels.status",
    "http": {
      "method": "GET",
      "path": "/api/channels/status"
    },
    "status": 200,
    "body": {
      "channels": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "state": "sample",
          "enabled": false,
          "configured": false,
          "credentialResolves": false,
          "runtime": {
            "observable": false,
            "running": false,
            "reason": "sample",
            "lastError": "sample",
            "observedAt": 0
          },
          "accountId": "sample",
          "metadata": {}
        }
      ],
      "health": [
        {}
      ]
    }
  },
  "channels.targets.resolve": {
    "methodId": "channels.targets.resolve",
    "http": {
      "method": "POST",
      "path": "/api/channels/targets/{surface}/resolve"
    },
    "status": 200,
    "body": {
      "surface": "sample",
      "target": {
        "surface": "sample",
        "input": "sample",
        "normalized": "sample",
        "kind": "sample",
        "to": "sample",
        "display": "sample",
        "accountId": "sample",
        "workspaceId": "sample",
        "channelId": "sample",
        "groupId": "sample",
        "threadId": "sample",
        "parentId": "sample",
        "sessionId": "sample",
        "sessionTarget": "sample",
        "bindingId": "sample",
        "directoryEntryId": "sample",
        "source": "sample",
        "metadata": {}
      }
    }
  },
  "channels.test.send": {
    "methodId": "channels.test.send",
    "http": null,
    "status": 200,
    "body": {
      "surface": "sample",
      "delivered": false,
      "responseId": "sample",
      "address": "sample",
      "error": "sample"
    }
  },
  "channels.tools.invoke": {
    "methodId": "channels.tools.invoke",
    "http": {
      "method": "POST",
      "path": "/api/channels/tools/{surface}/{toolId}"
    },
    "status": 200,
    "body": {
      "toolId": "sample",
      "surface": "sample",
      "result": {}
    }
  },
  "channels.tools.list": {
    "methodId": "channels.tools.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/tools"
    },
    "status": 200,
    "body": {
      "tools": [
        {
          "id": "sample",
          "surface": "sample",
          "name": "sample",
          "description": "sample",
          "actionIds": [
            "sample"
          ],
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.tools.surface.list": {
    "methodId": "channels.tools.surface.list",
    "http": {
      "method": "GET",
      "path": "/api/channels/tools/{surface}"
    },
    "status": 200,
    "body": {
      "tools": [
        {
          "id": "sample",
          "surface": "sample",
          "name": "sample",
          "description": "sample",
          "actionIds": [
            "sample"
          ],
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "homeassistant.conversation.cancel": {
    "methodId": "homeassistant.conversation.cancel",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/conversation/cancel"
    },
    "status": 200,
    "body": {
      "ok": false,
      "sessionId": "sample",
      "status": "sample"
    }
  },
  "homeassistant.conversation.health": {
    "methodId": "homeassistant.conversation.health",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/health"
    },
    "status": 200,
    "body": {}
  },
  "homeassistant.conversation.stream": {
    "methodId": "homeassistant.conversation.stream",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/conversation/stream"
    },
    "status": 200,
    "body": {}
  },
  "homeassistant.conversation.submit": {
    "methodId": "homeassistant.conversation.submit",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/conversation"
    },
    "status": 200,
    "body": {
      "ok": false,
      "status": "sample",
      "messageId": "sample",
      "conversationId": "sample",
      "sessionId": "sample",
      "error": "sample"
    }
  },
  "checkin.config.get": {
    "methodId": "checkin.config.get",
    "http": {
      "method": "GET",
      "path": "/api/checkin/config"
    },
    "status": 200,
    "body": {
      "config": {
        "enabled": false,
        "cadence": "sample",
        "deliveryChannel": "sample",
        "quietHours": "sample"
      },
      "schedule": {
        "state": "scheduled",
        "reason": "sample"
      }
    }
  },
  "checkin.config.set": {
    "methodId": "checkin.config.set",
    "http": {
      "method": "POST",
      "path": "/api/checkin/config"
    },
    "status": 200,
    "body": {
      "config": {
        "enabled": false,
        "cadence": "sample",
        "deliveryChannel": "sample",
        "quietHours": "sample"
      },
      "schedule": {
        "state": "scheduled",
        "reason": "sample"
      }
    }
  },
  "checkin.receipts.list": {
    "methodId": "checkin.receipts.list",
    "http": {
      "method": "GET",
      "path": "/api/checkin/receipts"
    },
    "status": 200,
    "body": {
      "receipts": [
        {
          "id": "sample",
          "ranAt": 0,
          "trigger": "scheduled",
          "outcome": "delivered",
          "briefingSummary": "sample",
          "decisionReason": "sample",
          "judgment": {
            "decisionId": "sample",
            "model": "sample",
            "reading": {
              "kind": "yes-no",
              "probability": 0,
              "verdict": "yes",
              "outcome": "act"
            },
            "note": {
              "decisionId": "sample",
              "fidelity": "supported",
              "reading": {
                "kind": "choice",
                "choice": "sample",
                "confidence": 0,
                "probabilities": {},
                "outcome": "act"
              }
            }
          },
          "deliveredMessage": "sample",
          "deliveryChannel": "sample",
          "deliveryId": "sample",
          "partsSent": 0,
          "partsTotal": 0,
          "error": "sample"
        }
      ]
    }
  },
  "checkin.run": {
    "methodId": "checkin.run",
    "http": {
      "method": "POST",
      "path": "/api/checkin/run"
    },
    "status": 200,
    "body": {
      "outcome": "delivered",
      "summary": "sample",
      "deliveryId": "sample",
      "error": "sample"
    }
  },
  "checkpoints.create": {
    "methodId": "checkpoints.create",
    "http": null,
    "status": 200,
    "body": {
      "checkpoint": {
        "id": "sample",
        "kind": "turn",
        "label": "sample",
        "createdAt": 0,
        "parentId": "sample",
        "turnId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "retentionClass": "short",
        "commit": "sample",
        "sizeBytes": 0
      },
      "noop": false
    }
  },
  "checkpoints.diff": {
    "methodId": "checkpoints.diff",
    "http": null,
    "status": 200,
    "body": {
      "diff": {
        "from": "sample",
        "to": "sample",
        "files": [
          "sample"
        ],
        "nativeRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "unifiedDiff": "sample",
        "stat": "sample"
      }
    }
  },
  "checkpoints.list": {
    "methodId": "checkpoints.list",
    "http": null,
    "status": 200,
    "body": {
      "checkpoints": [
        {
          "id": "sample",
          "kind": "turn",
          "label": "sample",
          "createdAt": 0,
          "parentId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "retentionClass": "short",
          "commit": "sample",
          "sizeBytes": 0
        }
      ],
      "retentionFailure": {
        "error": "sample",
        "at": 0
      },
      "historyTrimmed": {
        "count": 0,
        "reason": "sample",
        "at": 0
      }
    }
  },
  "checkpoints.restore": {
    "methodId": "checkpoints.restore",
    "http": null,
    "status": 200,
    "body": {
      "result": {
        "checkpointId": "sample",
        "safetyCheckpointId": "sample",
        "restoredFiles": [
          "sample"
        ],
        "removedFiles": [
          "sample"
        ],
        "failedPaths": [
          {
            "path": "sample",
            "reason": "sample"
          }
        ]
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "previewMethod": "sample",
        "options": [
          "sample"
        ],
        "otherSessions": [
          {
            "sessionId": "sample",
            "agentIds": [
              "sample"
            ],
            "files": [
              "sample"
            ]
          }
        ]
      }
    }
  },
  "checkpoints.restorePreview": {
    "methodId": "checkpoints.restorePreview",
    "http": null,
    "status": 200,
    "body": {
      "token": "sample",
      "expiresAt": 0,
      "preview": {
        "checkpointId": "sample",
        "label": "sample",
        "affectedPathCount": 0,
        "affectedPathSample": [
          "sample"
        ],
        "stat": "sample",
        "otherSessions": [
          {
            "sessionId": "sample",
            "agentIds": [
              "sample"
            ],
            "files": [
              "sample"
            ]
          }
        ],
        "takesBack": "sample"
      }
    }
  },
  "checkpoints.revertHunk": {
    "methodId": "checkpoints.revertHunk",
    "http": null,
    "status": 200,
    "body": {
      "receipt": {
        "reverted": false,
        "path": "sample",
        "hunkHeader": "sample",
        "addedLinesRemoved": 0,
        "removedLinesRestored": 0,
        "safetyCheckpointId": "sample",
        "undo": {
          "restoreCheckpointId": "sample"
        },
        "workspaceRoot": "sample"
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "previewMethod": "sample",
        "options": [
          "sample"
        ]
      }
    }
  },
  "checkpoints.revertHunkPreview": {
    "methodId": "checkpoints.revertHunkPreview",
    "http": null,
    "status": 200,
    "body": {
      "path": "sample",
      "applies": false,
      "conflict": "sample",
      "hunkHeader": "sample",
      "addedLinesRemoved": 0,
      "removedLinesRestored": 0,
      "matchedAtLine": 0,
      "token": "sample",
      "expiresAt": 0
    }
  },
  "ci.status": {
    "methodId": "ci.status",
    "http": {
      "method": "POST",
      "path": "/api/ci/status"
    },
    "status": 200,
    "body": {
      "report": {
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "overall": "passed",
        "jobs": [
          {
            "headSha": "sample",
            "runId": "sample",
            "jobId": "sample",
            "name": "sample",
            "status": "queued",
            "conclusion": "sample",
            "continueOnError": false,
            "url": "sample"
          }
        ],
        "violations": [
          "sample"
        ],
        "checkedAt": 0
      }
    }
  },
  "ci.watches.create": {
    "methodId": "ci.watches.create",
    "http": {
      "method": "POST",
      "path": "/api/ci/watches"
    },
    "status": 200,
    "body": {
      "watch": {
        "id": "sample",
        "continuationId": "sample",
        "project": "sample",
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "deliveryChannel": "sample",
        "triggerFixSession": false,
        "lastOverall": "passed",
        "createdAt": 0,
        "updatedAt": 0,
        "expiresAt": 0,
        "repair": {
          "failureKey": "sample",
          "outcome": "started",
          "at": 0,
          "attempts": 0,
          "retryAt": 0,
          "reason": "sample"
        }
      }
    }
  },
  "ci.watches.delete": {
    "methodId": "ci.watches.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/ci/watches/{watchId}"
    },
    "status": 200,
    "body": {
      "watchId": "sample",
      "deleted": false
    }
  },
  "ci.watches.list": {
    "methodId": "ci.watches.list",
    "http": {
      "method": "GET",
      "path": "/api/ci/watches"
    },
    "status": 200,
    "body": {
      "watches": [
        {
          "id": "sample",
          "continuationId": "sample",
          "project": "sample",
          "repo": "sample",
          "ref": "sample",
          "prNumber": 0,
          "deliveryChannel": "sample",
          "triggerFixSession": false,
          "lastOverall": "passed",
          "createdAt": 0,
          "updatedAt": 0,
          "expiresAt": 0,
          "repair": {
            "failureKey": "sample",
            "outcome": "started",
            "at": 0,
            "attempts": 0,
            "retryAt": 0,
            "reason": "sample"
          }
        }
      ]
    }
  },
  "ci.watches.run": {
    "methodId": "ci.watches.run",
    "http": {
      "method": "POST",
      "path": "/api/ci/watches/{watchId}/run"
    },
    "status": 200,
    "body": {
      "report": {
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "overall": "passed",
        "jobs": [
          {
            "headSha": "sample",
            "runId": "sample",
            "jobId": "sample",
            "name": "sample",
            "status": "queued",
            "conclusion": "sample",
            "continueOnError": false,
            "url": "sample"
          }
        ],
        "violations": [
          "sample"
        ],
        "checkedAt": 0
      },
      "notified": false,
      "notificationId": "sample",
      "fixSessionTriggered": false,
      "fixSessionId": "sample",
      "fixSessionError": "sample",
      "retired": false,
      "endedReason": "sample"
    }
  },
  "cloudflare.credentials.verify": {
    "methodId": "cloudflare.credentials.verify",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/validate"
    },
    "status": 200,
    "body": {
      "ok": false,
      "account": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "tokenSource": "sample"
    }
  },
  "cloudflare.disable": {
    "methodId": "cloudflare.disable",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/disable"
    },
    "status": 200,
    "body": {
      "ok": false,
      "steps": [
        {
          "name": "sample",
          "status": "ok",
          "message": "sample",
          "resourceId": "sample"
        }
      ],
      "remote": "disabled"
    }
  },
  "cloudflare.provision": {
    "methodId": "cloudflare.provision",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/provision"
    },
    "status": 200,
    "body": {
      "ok": false,
      "dryRun": false,
      "steps": [
        {
          "name": "sample",
          "status": "ok",
          "message": "sample",
          "resourceId": "sample"
        }
      ],
      "account": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "worker": {},
      "queues": {},
      "tunnel": {},
      "access": {},
      "dns": {},
      "kv": {},
      "durableObjects": {},
      "r2": {},
      "secretsStore": {},
      "verification": {
        "ok": false,
        "workerHealth": {
          "ok": false,
          "status": 0,
          "error": "sample"
        },
        "daemonBatchProxy": {
          "ok": false,
          "status": 0,
          "error": "sample"
        }
      },
      "generatedSecrets": {},
      "warnings": [
        "sample"
      ]
    }
  },
  "cloudflare.resources.list": {
    "methodId": "cloudflare.resources.list",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/discover"
    },
    "status": 200,
    "body": {
      "ok": false,
      "tokenSource": "sample",
      "accounts": [
        {
          "id": "sample",
          "name": "sample",
          "type": "sample"
        }
      ],
      "selectedAccount": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "zones": [
        {}
      ],
      "selectedZone": {},
      "workerSubdomain": "sample",
      "queues": [
        {}
      ],
      "kvNamespaces": [
        {}
      ],
      "durableObjectNamespaces": [
        {}
      ],
      "r2Buckets": [
        {}
      ],
      "secretsStores": [
        {}
      ],
      "tunnels": [
        {}
      ],
      "accessApplications": [
        {}
      ],
      "warnings": [
        "sample"
      ]
    }
  },
  "cloudflare.status": {
    "methodId": "cloudflare.status",
    "http": {
      "method": "GET",
      "path": "/api/cloudflare/status"
    },
    "status": 200,
    "body": {
      "enabled": false,
      "ready": false,
      "configured": {},
      "config": {},
      "warnings": [
        "sample"
      ],
      "tunnelConnector": {
        "state": "not-configured",
        "detail": "sample",
        "next": [
          "sample"
        ]
      }
    }
  },
  "cloudflare.token.create": {
    "methodId": "cloudflare.token.create",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/token/create"
    },
    "status": 200,
    "body": {
      "ok": false,
      "tokenId": "sample",
      "tokenName": "sample",
      "tokenSource": "sample",
      "reused": false,
      "replaced": {
        "tokenId": "sample",
        "revoked": false,
        "reason": "sample"
      },
      "residual": [
        "sample"
      ],
      "apiTokenRef": "sample",
      "generatedToken": "sample",
      "accountId": "sample",
      "zoneId": "sample",
      "permissions": [
        {
          "component": "sample",
          "scope": "sample",
          "permission": "sample",
          "alternatives": [
            "sample"
          ],
          "reason": "sample"
        }
      ]
    }
  },
  "cloudflare.token.requirements.get": {
    "methodId": "cloudflare.token.requirements.get",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/token/requirements"
    },
    "status": 200,
    "body": {
      "ok": false,
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "permissions": [
        {
          "component": "sample",
          "scope": "sample",
          "permission": "sample",
          "alternatives": [
            "sample"
          ],
          "reason": "sample"
        }
      ],
      "bootstrapToken": {
        "requiredForPlatformCreation": false,
        "storeInGoodVibes": false,
        "instructions": [
          "sample"
        ]
      }
    }
  },
  "cloudflare.worker.verify": {
    "methodId": "cloudflare.worker.verify",
    "http": {
      "method": "POST",
      "path": "/api/cloudflare/verify"
    },
    "status": 200,
    "body": {
      "ok": false,
      "workerHealth": {
        "ok": false,
        "status": 0,
        "error": "sample"
      },
      "daemonBatchProxy": {
        "ok": false,
        "status": 0,
        "error": "sample"
      }
    }
  },
  "companion.chat.attachments.remove": {
    "methodId": "companion.chat.attachments.remove",
    "http": {
      "method": "DELETE",
      "path": "/api/companion/chat/sessions/{sessionId}/messages/{messageId}/attachments/{artifactId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messageId": "sample",
      "artifactId": "sample",
      "name": "sample",
      "removed": false,
      "alreadyRemoved": false,
      "messageIds": [
        "sample"
      ]
    }
  },
  "companion.chat.branches.switch": {
    "methodId": "companion.chat.branches.switch",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/branches/switch"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messageId": "sample",
      "switched": false,
      "supersededMessageIds": [
        "sample"
      ],
      "restoredMessageIds": [
        "sample"
      ]
    }
  },
  "companion.chat.events.stream": {
    "methodId": "companion.chat.events.stream",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/sessions/{sessionId}/events"
    },
    "status": 200,
    "body": {}
  },
  "companion.chat.messages.create": {
    "methodId": "companion.chat.messages.create",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/messages"
    },
    "status": 200,
    "body": {
      "messageId": "sample"
    }
  },
  "companion.chat.messages.edit": {
    "methodId": "companion.chat.messages.edit",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/messages/edit"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "editedFrom": "sample",
      "messageId": "sample",
      "supersededMessageIds": [
        "sample"
      ],
      "turnStarted": false
    }
  },
  "companion.chat.messages.list": {
    "methodId": "companion.chat.messages.list",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/sessions/{sessionId}/messages"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "content": "sample",
          "contentRevision": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "removedAttachments": [
            {
              "artifactId": "sample",
              "name": "sample",
              "removedAt": 0
            }
          ],
          "createdAt": 0,
          "deliveryState": "cancelled",
          "failureReason": {
            "turnId": "sample",
            "headline": "sample",
            "cause": "sample",
            "changed": {
              "text": "sample",
              "known": false,
              "files": [
                "sample"
              ],
              "commands": 0,
              "messages": 0,
              "unknown": 0
            },
            "attempts": {
              "count": 0,
              "times": [
                0
              ]
            },
            "next": [
              {
                "action": "retry",
                "label": "sample"
              }
            ],
            "also": "sample",
            "tip": {
              "text": "sample",
              "command": "sample"
            },
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ]
          },
          "inReplyTo": "sample",
          "supersededAt": 0,
          "supersededReason": "regenerate",
          "revisionOf": "sample",
          "clientMessageId": "sample"
        }
      ],
      "total": 0,
      "more": false,
      "nextBefore": "sample"
    }
  },
  "companion.chat.messages.retry": {
    "methodId": "companion.chat.messages.retry",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/messages/retry"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "regeneratedFrom": "sample",
      "supersededMessageIds": [
        "sample"
      ],
      "turnStarted": false
    }
  },
  "companion.chat.messages.search": {
    "methodId": "companion.chat.messages.search",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/messages/search"
    },
    "status": 200,
    "body": {
      "query": "sample",
      "items": [
        {
          "sessionId": "sample",
          "sessionTitle": "sample",
          "messageId": "sample",
          "role": "sample",
          "snippet": "sample",
          "createdAt": 0
        }
      ],
      "total": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "companion.chat.messages.steer": {
    "methodId": "companion.chat.messages.steer",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/messages/steer"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messageId": "sample",
      "steered": false,
      "cancelledTurnId": "sample",
      "turnStarted": false
    }
  },
  "companion.chat.queuedMessages.delete": {
    "methodId": "companion.chat.queuedMessages.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/companion/chat/sessions/{sessionId}/queued-messages/{messageId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "id": "sample",
      "deleted": false
    }
  },
  "companion.chat.queuedMessages.edit": {
    "methodId": "companion.chat.queuedMessages.edit",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/queued-messages/{messageId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "id": "sample",
      "text": "sample"
    }
  },
  "companion.chat.queuedMessages.list": {
    "methodId": "companion.chat.queuedMessages.list",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/sessions/{sessionId}/queued-messages"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "queuedAt": 0,
          "text": "sample"
        }
      ]
    }
  },
  "companion.chat.sessions.close": {
    "methodId": "companion.chat.sessions.close",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/close"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "status": "sample"
    }
  },
  "companion.chat.sessions.create": {
    "methodId": "companion.chat.sessions.create",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "createdAt": 0,
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      }
    }
  },
  "companion.chat.sessions.delete": {
    "methodId": "companion.chat.sessions.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/companion/chat/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "deleted": false
    }
  },
  "companion.chat.sessions.get": {
    "methodId": "companion.chat.sessions.get",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "content": "sample",
          "contentRevision": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "removedAttachments": [
            {
              "artifactId": "sample",
              "name": "sample",
              "removedAt": 0
            }
          ],
          "createdAt": 0,
          "deliveryState": "cancelled",
          "failureReason": {
            "turnId": "sample",
            "headline": "sample",
            "cause": "sample",
            "changed": {
              "text": "sample",
              "known": false,
              "files": [
                "sample"
              ],
              "commands": 0,
              "messages": 0,
              "unknown": 0
            },
            "attempts": {
              "count": 0,
              "times": [
                0
              ]
            },
            "next": [
              {
                "action": "retry",
                "label": "sample"
              }
            ],
            "also": "sample",
            "tip": {
              "text": "sample",
              "command": "sample"
            },
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ]
          },
          "inReplyTo": "sample",
          "supersededAt": 0,
          "supersededReason": "regenerate",
          "revisionOf": "sample",
          "clientMessageId": "sample"
        }
      ]
    }
  },
  "companion.chat.sessions.list": {
    "methodId": "companion.chat.sessions.list",
    "http": {
      "method": "GET",
      "path": "/api/companion/chat/sessions"
    },
    "status": 200,
    "body": {
      "sessions": [
        {
          "id": "sample",
          "kind": "companion-chat",
          "reasoningEffort": "none",
          "title": "sample",
          "model": "sample",
          "provider": "sample",
          "systemPrompt": "sample",
          "project": "sample",
          "createdBy": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "closedAt": 0,
          "messageCount": 0
        }
      ],
      "totals": {
        "sessions": 0,
        "active": 0,
        "closed": 0
      },
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "companion.chat.sessions.reopen": {
    "methodId": "companion.chat.sessions.reopen",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/reopen"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "status": "sample",
      "reopened": false
    }
  },
  "companion.chat.sessions.update": {
    "methodId": "companion.chat.sessions.update",
    "http": {
      "method": "PATCH",
      "path": "/api/companion/chat/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      }
    }
  },
  "companion.chat.turns.cancel": {
    "methodId": "companion.chat.turns.cancel",
    "http": {
      "method": "POST",
      "path": "/api/companion/chat/sessions/{sessionId}/turns/cancel"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "turnId": "sample",
      "cancelled": false,
      "alreadyCancelled": false,
      "stoppedBeforeStart": false,
      "messageIds": [
        "sample"
      ],
      "partialPersisted": false
    }
  },
  "config.get": {
    "methodId": "config.get",
    "http": {
      "method": "GET",
      "path": "/config"
    },
    "status": 200,
    "body": {
      "danger": {},
      "controlPlane": {},
      "web": {},
      "network": {},
      "service": {},
      "providers": {},
      "ui": {},
      "channels": {},
      "watchers": {},
      "memory": {}
    }
  },
  "config.reset": {
    "methodId": "config.reset",
    "http": {
      "method": "POST",
      "path": "/config/reset"
    },
    "status": 200,
    "body": {
      "success": false,
      "key": "sample",
      "value": "sample",
      "persistedTo": "sample",
      "tier": "sample",
      "daemonOwned": false
    }
  },
  "config.set": {
    "methodId": "config.set",
    "http": {
      "method": "POST",
      "path": "/config"
    },
    "status": 200,
    "body": {
      "success": false,
      "key": "sample",
      "value": "sample",
      "persistedTo": "sample",
      "tier": "sample",
      "daemonOwned": false
    }
  },
  "config.setMany": {
    "methodId": "config.setMany",
    "http": {
      "method": "POST",
      "path": "/config/many"
    },
    "status": 200,
    "body": {
      "success": false,
      "revision": 0,
      "entries": [
        {
          "key": "sample",
          "value": "sample",
          "persistedTo": "sample",
          "tier": "sample",
          "effectiveOrigin": "sample",
          "daemonOwned": false
        }
      ]
    }
  },
  "credentials.delete": {
    "methodId": "credentials.delete",
    "http": null,
    "status": 200,
    "body": {
      "success": false,
      "key": "sample",
      "secretKey": "sample",
      "scope": "sample",
      "cleared": false
    }
  },
  "credentials.get": {
    "methodId": "credentials.get",
    "http": {
      "method": "GET",
      "path": "/config/credentials"
    },
    "status": 200,
    "body": {
      "available": false,
      "credentials": [
        {
          "key": "sample",
          "configured": false,
          "usable": false,
          "source": "sample",
          "scope": "sample",
          "secure": false,
          "overriddenByEnv": false,
          "refSource": "sample",
          "reference": "not-checked"
        }
      ]
    }
  },
  "credentials.set": {
    "methodId": "credentials.set",
    "http": null,
    "status": 200,
    "body": {
      "success": false,
      "key": "sample",
      "secretKey": "sample",
      "scope": "sample",
      "reference": "sample",
      "configScope": "sample",
      "ownership": "sample",
      "credentialScope": "sample"
    }
  },
  "continuity.snapshot": {
    "methodId": "continuity.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/continuity"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "status": "sample",
      "recoveryState": "sample",
      "lastSessionPointer": "sample",
      "recoveryFilePresent": false,
      "recoveryFile": {
        "title": "sample",
        "timestamp": 0,
        "sessionId": "sample",
        "returnContext": {
          "activityLabel": "sample",
          "statusLabel": "sample",
          "lastUserPrompt": "sample",
          "lastAssistantReply": "sample",
          "pendingApprovals": 0,
          "toolCallCount": 0,
          "toolResultCount": 0,
          "assistantTurnCount": 0,
          "userTurnCount": 0,
          "lastRole": "sample",
          "activeTasks": 0,
          "blockedTasks": 0,
          "remoteContracts": 0,
          "remoteRunners": [
            "sample"
          ],
          "worktreeCount": 0,
          "worktreePaths": [
            "sample"
          ],
          "openPanels": [
            "sample"
          ],
          "lines": [
            "sample"
          ],
          "assistedNarrative": "sample"
        }
      }
    }
  },
  "contracts.budget": {
    "methodId": "contracts.budget",
    "http": null,
    "status": 200,
    "body": {
      "budget": {
        "maxTokens": 0,
        "maxCostUsd": 0
      }
    }
  },
  "contracts.cancel": {
    "methodId": "contracts.cancel",
    "http": {
      "method": "POST",
      "path": "/api/contracts/{contractId}/cancel"
    },
    "status": 200,
    "body": {
      "cancelled": false
    }
  },
  "contracts.dispatch": {
    "methodId": "contracts.dispatch",
    "http": null,
    "status": 200,
    "body": {
      "contract": {
        "originalSource": {
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "conversationContext": [
            {
              "role": "user",
              "content": "sample"
            }
          ],
          "selectedDiffContext": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0,
            "unifiedDiff": "sample",
            "provenance": {
              "kind": "session",
              "sessionId": "sample",
              "baselineCheckpointId": "sample",
              "latestCheckpointId": "sample"
            }
          }
        },
        "taskEvidence": "sample",
        "reviewInventory": {
          "paths": [
            "sample"
          ],
          "source": "git",
          "errors": [
            "sample"
          ]
        },
        "reviewExclusions": [
          {
            "files": [
              "sample"
            ],
            "reason": "sample"
          }
        ],
        "nativeSource": {
          "sourceId": "sample",
          "sourceRevision": "sample",
          "inputRevision": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "attachments": [
            {
              "artifactId": "sample",
              "label": "sample",
              "filename": "sample",
              "mimeType": "sample",
              "sizeBytes": 0
            }
          ]
        },
        "nativeDecisions": {
          "schemaVersion": 1,
          "history": [
            {
              "schemaVersion": 1,
              "stage": "shape",
              "targetId": "sample",
              "decision": {
                "schemaVersion": 1,
                "decisionId": "sample",
                "binding": {
                  "sourceId": "sample",
                  "inputRevision": "sample",
                  "actionId": "sample",
                  "actionRevision": "sample",
                  "authorityId": "sample",
                  "authorityRevision": "sample",
                  "scopeId": "sample",
                  "scopeRevision": "sample"
                },
                "judgmentDecisionIds": [
                  "sample"
                ],
                "evidence": [
                  {
                    "id": "sample",
                    "revision": "sample"
                  }
                ],
                "summary": "sample",
                "outcome": "act"
              },
              "operationRevision": "sample"
            }
          ],
          "pending": {},
          "spent": {},
          "plannerOutputs": {},
          "attemptChoices": {},
          "attemptedChoices": {}
        },
        "nativeProgress": {
          "schemaVersion": 1,
          "state": "deciding",
          "stage": "sample",
          "targetId": "sample",
          "until": {
            "id": "sample",
            "revision": "sample"
          }
        },
        "nativeWaiting": {
          "schemaVersion": 1,
          "requests": [
            {
              "logicalRequestId": "sample",
              "attempt": {
                "attempt": 0,
                "endpointIndex": 0,
                "dispatched": false,
                "endpointKind": "hosted",
                "requestedModel": "sample",
                "latencyMs": 0,
                "outcome": "answered",
                "requestId": "sample",
                "status": 0
              },
              "elapsedMs": 0,
              "nextDelayMs": 0
            }
          ]
        },
        "durableAdmission": {
          "schemaVersion": 1,
          "key": {
            "workId": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "attemptId": "sample"
          },
          "binding": {
            "sourceId": "sample",
            "inputRevision": "sample",
            "actionId": "sample",
            "actionRevision": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopeId": "sample",
            "scopeRevision": "sample"
          },
          "input": {
            "ask": "sample",
            "sessionId": "sample",
            "origin": "turn",
            "projectRoot": "sample",
            "nativeSource": {
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputRevision": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "goal": "sample",
              "criteria": [
                "sample"
              ],
              "attachments": [
                {
                  "artifactId": "sample",
                  "label": "sample",
                  "filename": "sample",
                  "mimeType": "sample",
                  "sizeBytes": 0
                }
              ]
            },
            "proposedUnits": [
              {
                "task": "sample",
                "template": "sample"
              }
            ],
            "parentAgentId": "sample",
            "budget": {
              "maxTokens": 0,
              "maxCostUsd": 0
            },
            "isolation": "auto",
            "selectedModel": {
              "id": "sample",
              "provider": "sample",
              "registryKey": "sample",
              "displayName": "sample"
            },
            "taskEvidence": "sample"
          },
          "contractId": "sample",
          "ownerAgentId": "sample",
          "payloadRevision": "sample"
        },
        "durableLaunchState": "prepared",
        "inputSnapshot": {
          "version": 1,
          "id": "sample",
          "sourceRoot": "sample",
          "sourceIdentity": "sample",
          "gitIdentity": "sample",
          "ownerHead": "sample",
          "ownerRef": "sample",
          "indexFingerprint": "sample",
          "inputTree": "sample",
          "inputCommit": "sample",
          "capturedAt": 0,
          "dirty": false,
          "exclusions": [
            "sample"
          ],
          "files": [
            {
              "path": "sample",
              "kind": "file",
              "mode": "100644",
              "oid": "sample",
              "identity": "sample",
              "digest": "sample"
            }
          ]
        },
        "id": "sample",
        "schemaVersion": 0,
        "sessionId": "sample",
        "origin": "turn",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "ownerPrincipalId": "sample",
        "sessionCreatedForDispatch": false,
        "ask": "sample",
        "selectedModel": {
          "id": "sample",
          "provider": "sample",
          "registryKey": "sample",
          "displayName": "sample"
        },
        "ownerAgentId": "sample",
        "parentAgentId": "sample",
        "projectRoot": "sample",
        "isolation": "worktree",
        "requestedIsolation": "auto",
        "branch": "sample",
        "worktreePath": "sample",
        "baseBranch": "sample",
        "baseline": {
          "version": 2,
          "head": "sample",
          "dirty": {}
        },
        "sessionMode": false,
        "proposedUnits": [
          {
            "task": "sample",
            "template": "sample"
          }
        ],
        "draftPlan": {
          "goal": "sample",
          "units": [
            {
              "id": "sample",
              "title": "sample",
              "brief": "sample",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0
            }
          ]
        },
        "budget": {
          "maxTokens": 0,
          "maxCostUsd": 0
        },
        "goal": "sample",
        "criteria": [
          {
            "id": "sample",
            "text": "sample",
            "origin": "stated",
            "quote": "sample",
            "serves": [
              "sample"
            ],
            "contribution": {
              "kind": "outcome",
              "reason": "sample",
              "verification": "sample"
            },
            "disposition": "judged",
            "dispositionReason": "sample",
            "status": "unread",
            "readings": [
              {
                "checkId": "sample",
                "at": 0,
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act",
                "severity": "critical",
                "decisionId": "sample",
                "severityDecisionId": "sample",
                "rationale": "sample"
              }
            ]
          }
        ],
        "groups": [
          {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "kind": "work",
            "repairs": {
              "scope": "unit",
              "targetId": "sample",
              "criterionIds": [
                "sample"
              ],
              "conflict": {
                "branch": "sample",
                "files": [
                  "sample"
                ]
              }
            },
            "dependsOn": [
              "sample"
            ],
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "unitIds": [
              "sample"
            ],
            "status": "pending",
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "fixRounds": 0,
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            }
          }
        ],
        "units": [
          {
            "id": "sample",
            "groupId": "sample",
            "title": "sample",
            "goal": "sample",
            "brief": "sample",
            "role": "implement",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0,
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "status": "pending",
            "agentIds": [
              "sample"
            ],
            "activeAgentId": "sample",
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "nudges": [
              {
                "id": "sample",
                "checkId": "sample",
                "at": 0,
                "kinds": [
                  "unmet"
                ],
                "criterionIds": [
                  "sample"
                ],
                "text": "sample",
                "delivery": "hold",
                "agentId": "sample",
                "consumedAt": 0
              }
            ],
            "fixRounds": 0,
            "freshAgents": 0,
            "transportRetries": 0,
            "touchedPaths": [
              "sample"
            ],
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "answer": "sample",
            "lastOutput": "sample",
            "readEvidence": [
              {
                "path": "sample",
                "returnedRanges": [
                  "sample"
                ],
                "returnedLines": 0,
                "returnedContent": "sample",
                "contentKind": "declared-reference"
              }
            ],
            "commandEvidence": [
              {
                "agentId": "sample",
                "callId": "sample",
                "turn": 0,
                "callIndex": 0,
                "command": "sample",
                "success": false,
                "head": "sample"
              }
            ],
            "lastReport": {
              "version": 1,
              "summary": "sample",
              "filesCreated": [
                "sample"
              ],
              "filesModified": [
                "sample"
              ],
              "filesDeleted": [
                "sample"
              ],
              "archetype": "engineer",
              "gatheredContext": [
                "sample"
              ],
              "plannedActions": [
                "sample"
              ],
              "appliedChanges": [
                "sample"
              ],
              "decisions": [
                {
                  "what": "sample",
                  "why": "sample"
                }
              ],
              "issues": [
                "sample"
              ],
              "uncertainties": [
                "sample"
              ]
            },
            "failureReason": "sample",
            "failureKind": "transport",
            "dropped": "sample",
            "heardAt": 0,
            "attemptOf": "sample",
            "attemptIndex": 0,
            "attemptSelection": {
              "engineGroupId": "sample",
              "candidateIds": [
                "sample"
              ],
              "proposedId": "sample",
              "outcome": "act",
              "reasons": "sample",
              "decisionId": "sample",
              "pickedId": "sample"
            },
            "attemptUnits": [
              {
                "id": "sample",
                "groupId": "sample",
                "title": "sample",
                "goal": "sample",
                "brief": "sample",
                "role": "implement",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0,
                "criteria": [
                  {
                    "id": "sample",
                    "text": "sample",
                    "origin": "stated",
                    "quote": "sample",
                    "serves": [
                      "sample"
                    ],
                    "contribution": {
                      "kind": "outcome",
                      "reason": "sample",
                      "verification": "sample"
                    },
                    "disposition": "judged",
                    "dispositionReason": "sample",
                    "status": "unread",
                    "readings": [
                      {
                        "checkId": "sample",
                        "at": 0,
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act",
                        "severity": "critical",
                        "decisionId": "sample",
                        "severityDecisionId": "sample",
                        "rationale": "sample"
                      }
                    ]
                  }
                ],
                "status": "pending",
                "agentIds": [
                  "sample"
                ],
                "activeAgentId": "sample",
                "route": {
                  "model": "sample",
                  "provider": "sample",
                  "fallbackModels": [
                    "sample"
                  ],
                  "routing": {
                    "providerSelection": "inherit-current",
                    "providerFailurePolicy": "ordered-fallbacks",
                    "fallbackModels": [
                      "sample"
                    ]
                  },
                  "reasoningEffort": "sample",
                  "reason": "sample"
                },
                "checks": [
                  {
                    "id": "sample",
                    "at": 0,
                    "trigger": "turn-end",
                    "claims": {
                      "kind": "files_verified",
                      "summary": "sample"
                    },
                    "gates": [
                      {
                        "gate": "sample",
                        "passed": false,
                        "output": "sample",
                        "durationMs": 0,
                        "skipped": false,
                        "outcome": "passed",
                        "required": false,
                        "reason": "sample",
                        "completion": {
                          "kind": "command-exit",
                          "exitCode": 0
                        },
                        "provenance": {
                          "sourceBefore": "sample",
                          "sourceAfter": "sample",
                          "definitionBefore": "sample",
                          "definitionAfter": "sample",
                          "root": "sample",
                          "scope": [
                            "sample"
                          ]
                        },
                        "backend": "bubblewrap"
                      }
                    ],
                    "goal": {
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act"
                    },
                    "quality": {
                      "placeholder": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "tests_weakened": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "breaks_existing": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "out_of_scope": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "hidden_failure": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "unsupported_claims": {
                        "verdict": "yes",
                        "outcome": "act"
                      }
                    },
                    "result": "pass",
                    "problems": [
                      "unmet"
                    ],
                    "qualityProblems": [
                      "placeholder"
                    ],
                    "decisionIds": [
                      "sample"
                    ],
                    "notJudged": "sample",
                    "evidenceDigest": "sample",
                    "reviewedFiles": [
                      {
                        "path": "sample",
                        "sha256": "sample"
                      }
                    ]
                  }
                ],
                "nudges": [
                  {
                    "id": "sample",
                    "checkId": "sample",
                    "at": 0,
                    "kinds": [
                      "unmet"
                    ],
                    "criterionIds": [
                      "sample"
                    ],
                    "text": "sample",
                    "delivery": "hold",
                    "agentId": "sample",
                    "consumedAt": 0
                  }
                ],
                "fixRounds": 0,
                "freshAgents": 0,
                "transportRetries": 0,
                "touchedPaths": [
                  "sample"
                ],
                "baseline": {
                  "version": 2,
                  "head": "sample",
                  "dirty": {}
                },
                "usage": {
                  "inputTokens": 0,
                  "outputTokens": 0,
                  "cacheReadTokens": 0,
                  "cacheWriteTokens": 0,
                  "reasoningTokens": 0,
                  "llmCallCount": 0,
                  "turnCount": 0,
                  "toolCallCount": 0,
                  "costUsd": 0,
                  "costState": "priced",
                  "costSource": "user",
                  "pricingAsOf": "sample"
                },
                "answer": "sample",
                "lastOutput": "sample",
                "readEvidence": [
                  {
                    "path": "sample",
                    "returnedRanges": [
                      "sample"
                    ],
                    "returnedLines": 0,
                    "returnedContent": "sample",
                    "contentKind": "declared-reference"
                  }
                ],
                "commandEvidence": [
                  {
                    "agentId": "sample",
                    "callId": "sample",
                    "turn": 0,
                    "callIndex": 0,
                    "command": "sample",
                    "success": false,
                    "head": "sample"
                  }
                ],
                "lastReport": {
                  "version": 1,
                  "summary": "sample",
                  "filesCreated": [
                    "sample"
                  ],
                  "filesModified": [
                    "sample"
                  ],
                  "filesDeleted": [
                    "sample"
                  ],
                  "archetype": "engineer",
                  "gatheredContext": [
                    "sample"
                  ],
                  "plannedActions": [
                    "sample"
                  ],
                  "appliedChanges": [
                    "sample"
                  ],
                  "decisions": [
                    {
                      "what": "sample",
                      "why": "sample"
                    }
                  ],
                  "issues": [
                    "sample"
                  ],
                  "uncertainties": [
                    "sample"
                  ]
                },
                "failureReason": "sample",
                "failureKind": "transport",
                "dropped": "sample",
                "heardAt": 0,
                "attemptOf": "sample",
                "attemptIndex": 0,
                "attemptSelection": {
                  "engineGroupId": "sample",
                  "candidateIds": [
                    "sample"
                  ],
                  "proposedId": "sample",
                  "outcome": "act",
                  "reasons": "sample",
                  "decisionId": "sample",
                  "pickedId": "sample"
                }
              }
            ]
          }
        ],
        "shape": {
          "forbids_delegation": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "requests_parallel_agents": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "forbids_writing": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "asks_for_attempts": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "project_review": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "decisionIds": [
            "sample"
          ]
        },
        "status": "queued",
        "statusBeforeOwner": "queued",
        "resumeFrom": "queued",
        "checks": [
          {
            "id": "sample",
            "at": 0,
            "trigger": "turn-end",
            "claims": {
              "kind": "files_verified",
              "summary": "sample"
            },
            "gates": [
              {
                "gate": "sample",
                "passed": false,
                "output": "sample",
                "durationMs": 0,
                "skipped": false,
                "outcome": "passed",
                "required": false,
                "reason": "sample",
                "completion": {
                  "kind": "command-exit",
                  "exitCode": 0
                },
                "provenance": {
                  "sourceBefore": "sample",
                  "sourceAfter": "sample",
                  "definitionBefore": "sample",
                  "definitionAfter": "sample",
                  "root": "sample",
                  "scope": [
                    "sample"
                  ]
                },
                "backend": "bubblewrap"
              }
            ],
            "goal": {
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act"
            },
            "quality": {
              "placeholder": {
                "verdict": "yes",
                "outcome": "act"
              },
              "tests_weakened": {
                "verdict": "yes",
                "outcome": "act"
              },
              "breaks_existing": {
                "verdict": "yes",
                "outcome": "act"
              },
              "out_of_scope": {
                "verdict": "yes",
                "outcome": "act"
              },
              "hidden_failure": {
                "verdict": "yes",
                "outcome": "act"
              },
              "unsupported_claims": {
                "verdict": "yes",
                "outcome": "act"
              }
            },
            "result": "pass",
            "problems": [
              "unmet"
            ],
            "qualityProblems": [
              "placeholder"
            ],
            "decisionIds": [
              "sample"
            ],
            "notJudged": "sample",
            "evidenceDigest": "sample",
            "reviewedFiles": [
              {
                "path": "sample",
                "sha256": "sample"
              }
            ]
          }
        ],
        "fixRounds": 0,
        "escalations": [
          {
            "id": "sample",
            "at": 0,
            "scope": "plan",
            "targetId": "sample",
            "reason": "plan-unresolved",
            "question": "sample",
            "unmetCriterionIds": [
              "sample"
            ],
            "decisionIds": [
              "sample"
            ],
            "failurePause": true,
            "recheckPending": {
              "summary": "sample"
            },
            "resolvedAt": 0,
            "reply": {
              "text": "sample",
              "reading": "approve",
              "outcome": "act",
              "decisionId": "sample"
            }
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "at": 0,
            "action": "created",
            "targetId": "sample",
            "reason": "sample",
            "decisionIds": [
              "sample"
            ],
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "record": {
              "kind": "fix-scheduled"
            }
          }
        ],
        "usage": {
          "inputTokens": 0,
          "outputTokens": 0,
          "cacheReadTokens": 0,
          "cacheWriteTokens": 0,
          "reasoningTokens": 0,
          "llmCallCount": 0,
          "turnCount": 0,
          "toolCallCount": 0,
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample"
        },
        "judgmentUsage": {
          "calls": 0,
          "inputTokens": 0,
          "outputTokens": 0
        },
        "plannerAgentIds": [
          "sample"
        ],
        "agentUsage": {},
        "answer": "sample",
        "statusLine": "sample",
        "planningPhase": "sample",
        "commit": {
          "status": "committed",
          "hash": "sample",
          "note": "sample"
        },
        "budgetSetByOwner": false,
        "heldChange": {
          "at": 0,
          "step": "sample",
          "said": "sample"
        },
        "failureKind": "transport",
        "error": "sample",
        "createdAt": 0,
        "completedAt": 0,
        "statusChangedAt": 0
      },
      "ownerAgentId": "sample",
      "replayed": false
    }
  },
  "contracts.get": {
    "methodId": "contracts.get",
    "http": {
      "method": "GET",
      "path": "/api/contracts/{contractId}"
    },
    "status": 200,
    "body": {
      "originalSource": {
        "goal": "sample",
        "criteria": [
          "sample"
        ],
        "conversationContext": [
          {
            "role": "user",
            "content": "sample"
          }
        ],
        "selectedDiffContext": {
          "kind": "session",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "fileIndex": 0,
          "hunkIndex": 0,
          "unifiedDiff": "sample",
          "provenance": {
            "kind": "session",
            "sessionId": "sample",
            "baselineCheckpointId": "sample",
            "latestCheckpointId": "sample"
          }
        }
      },
      "taskEvidence": "sample",
      "reviewInventory": {
        "paths": [
          "sample"
        ],
        "source": "git",
        "errors": [
          "sample"
        ]
      },
      "reviewExclusions": [
        {
          "files": [
            "sample"
          ],
          "reason": "sample"
        }
      ],
      "nativeSource": {
        "sourceId": "sample",
        "sourceRevision": "sample",
        "inputRevision": "sample",
        "criteriaId": "sample",
        "criteriaRevision": "sample",
        "goal": "sample",
        "criteria": [
          "sample"
        ],
        "attachments": [
          {
            "artifactId": "sample",
            "label": "sample",
            "filename": "sample",
            "mimeType": "sample",
            "sizeBytes": 0
          }
        ]
      },
      "nativeDecisions": {
        "schemaVersion": 1,
        "history": [
          {
            "schemaVersion": 1,
            "stage": "shape",
            "targetId": "sample",
            "decision": {
              "schemaVersion": 1,
              "decisionId": "sample",
              "binding": {
                "sourceId": "sample",
                "inputRevision": "sample",
                "actionId": "sample",
                "actionRevision": "sample",
                "authorityId": "sample",
                "authorityRevision": "sample",
                "scopeId": "sample",
                "scopeRevision": "sample"
              },
              "judgmentDecisionIds": [
                "sample"
              ],
              "evidence": [
                {
                  "id": "sample",
                  "revision": "sample"
                }
              ],
              "summary": "sample",
              "outcome": "act"
            },
            "operationRevision": "sample"
          }
        ],
        "pending": {},
        "spent": {},
        "plannerOutputs": {},
        "attemptChoices": {},
        "attemptedChoices": {}
      },
      "nativeProgress": {
        "schemaVersion": 1,
        "state": "deciding",
        "stage": "sample",
        "targetId": "sample",
        "until": {
          "id": "sample",
          "revision": "sample"
        }
      },
      "nativeWaiting": {
        "schemaVersion": 1,
        "requests": [
          {
            "logicalRequestId": "sample",
            "attempt": {
              "attempt": 0,
              "endpointIndex": 0,
              "dispatched": false,
              "endpointKind": "hosted",
              "requestedModel": "sample",
              "latencyMs": 0,
              "outcome": "answered",
              "requestId": "sample",
              "status": 0
            },
            "elapsedMs": 0,
            "nextDelayMs": 0
          }
        ]
      },
      "durableAdmission": {
        "schemaVersion": 1,
        "key": {
          "workId": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "attemptId": "sample"
        },
        "binding": {
          "sourceId": "sample",
          "inputRevision": "sample",
          "actionId": "sample",
          "actionRevision": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopeId": "sample",
          "scopeRevision": "sample"
        },
        "input": {
          "ask": "sample",
          "sessionId": "sample",
          "origin": "turn",
          "projectRoot": "sample",
          "nativeSource": {
            "sourceId": "sample",
            "sourceRevision": "sample",
            "inputRevision": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "attachments": [
              {
                "artifactId": "sample",
                "label": "sample",
                "filename": "sample",
                "mimeType": "sample",
                "sizeBytes": 0
              }
            ]
          },
          "proposedUnits": [
            {
              "task": "sample",
              "template": "sample"
            }
          ],
          "parentAgentId": "sample",
          "budget": {
            "maxTokens": 0,
            "maxCostUsd": 0
          },
          "isolation": "auto",
          "selectedModel": {
            "id": "sample",
            "provider": "sample",
            "registryKey": "sample",
            "displayName": "sample"
          },
          "taskEvidence": "sample"
        },
        "contractId": "sample",
        "ownerAgentId": "sample",
        "payloadRevision": "sample"
      },
      "durableLaunchState": "prepared",
      "inputSnapshot": {
        "version": 1,
        "id": "sample",
        "sourceRoot": "sample",
        "sourceIdentity": "sample",
        "gitIdentity": "sample",
        "ownerHead": "sample",
        "ownerRef": "sample",
        "indexFingerprint": "sample",
        "inputTree": "sample",
        "inputCommit": "sample",
        "capturedAt": 0,
        "dirty": false,
        "exclusions": [
          "sample"
        ],
        "files": [
          {
            "path": "sample",
            "kind": "file",
            "mode": "100644",
            "oid": "sample",
            "identity": "sample",
            "digest": "sample"
          }
        ]
      },
      "id": "sample",
      "schemaVersion": 0,
      "sessionId": "sample",
      "origin": "turn",
      "clientOrigin": {
        "host": "sample",
        "program": "sample",
        "pid": 0,
        "startedAt": 0,
        "processIdentity": "sample",
        "device": "sample",
        "principal": "sample",
        "sessionId": "sample",
        "projectRoot": "sample",
        "detached": false,
        "alive": false
      },
      "ownerPrincipalId": "sample",
      "sessionCreatedForDispatch": false,
      "ask": "sample",
      "selectedModel": {
        "id": "sample",
        "provider": "sample",
        "registryKey": "sample",
        "displayName": "sample"
      },
      "ownerAgentId": "sample",
      "parentAgentId": "sample",
      "projectRoot": "sample",
      "isolation": "worktree",
      "requestedIsolation": "auto",
      "branch": "sample",
      "worktreePath": "sample",
      "baseBranch": "sample",
      "baseline": {
        "version": 2,
        "head": "sample",
        "dirty": {}
      },
      "sessionMode": false,
      "proposedUnits": [
        {
          "task": "sample",
          "template": "sample"
        }
      ],
      "draftPlan": {
        "goal": "sample",
        "units": [
          {
            "id": "sample",
            "title": "sample",
            "brief": "sample",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0
          }
        ]
      },
      "budget": {
        "maxTokens": 0,
        "maxCostUsd": 0
      },
      "goal": "sample",
      "criteria": [
        {
          "id": "sample",
          "text": "sample",
          "origin": "stated",
          "quote": "sample",
          "serves": [
            "sample"
          ],
          "contribution": {
            "kind": "outcome",
            "reason": "sample",
            "verification": "sample"
          },
          "disposition": "judged",
          "dispositionReason": "sample",
          "status": "unread",
          "readings": [
            {
              "checkId": "sample",
              "at": 0,
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act",
              "severity": "critical",
              "decisionId": "sample",
              "severityDecisionId": "sample",
              "rationale": "sample"
            }
          ]
        }
      ],
      "groups": [
        {
          "id": "sample",
          "title": "sample",
          "goal": "sample",
          "kind": "work",
          "repairs": {
            "scope": "unit",
            "targetId": "sample",
            "criterionIds": [
              "sample"
            ],
            "conflict": {
              "branch": "sample",
              "files": [
                "sample"
              ]
            }
          },
          "dependsOn": [
            "sample"
          ],
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "unitIds": [
            "sample"
          ],
          "status": "pending",
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "fixRounds": 0,
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          }
        }
      ],
      "units": [
        {
          "id": "sample",
          "groupId": "sample",
          "title": "sample",
          "goal": "sample",
          "brief": "sample",
          "role": "implement",
          "dependsOn": [
            "sample"
          ],
          "files": [
            "sample"
          ],
          "attempts": 0,
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "status": "pending",
          "agentIds": [
            "sample"
          ],
          "activeAgentId": "sample",
          "route": {
            "model": "sample",
            "provider": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "reasoningEffort": "sample",
            "reason": "sample"
          },
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "nudges": [
            {
              "id": "sample",
              "checkId": "sample",
              "at": 0,
              "kinds": [
                "unmet"
              ],
              "criterionIds": [
                "sample"
              ],
              "text": "sample",
              "delivery": "hold",
              "agentId": "sample",
              "consumedAt": 0
            }
          ],
          "fixRounds": 0,
          "freshAgents": 0,
          "transportRetries": 0,
          "touchedPaths": [
            "sample"
          ],
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "answer": "sample",
          "lastOutput": "sample",
          "readEvidence": [
            {
              "path": "sample",
              "returnedRanges": [
                "sample"
              ],
              "returnedLines": 0,
              "returnedContent": "sample",
              "contentKind": "declared-reference"
            }
          ],
          "commandEvidence": [
            {
              "agentId": "sample",
              "callId": "sample",
              "turn": 0,
              "callIndex": 0,
              "command": "sample",
              "success": false,
              "head": "sample"
            }
          ],
          "lastReport": {
            "version": 1,
            "summary": "sample",
            "filesCreated": [
              "sample"
            ],
            "filesModified": [
              "sample"
            ],
            "filesDeleted": [
              "sample"
            ],
            "archetype": "engineer",
            "gatheredContext": [
              "sample"
            ],
            "plannedActions": [
              "sample"
            ],
            "appliedChanges": [
              "sample"
            ],
            "decisions": [
              {
                "what": "sample",
                "why": "sample"
              }
            ],
            "issues": [
              "sample"
            ],
            "uncertainties": [
              "sample"
            ]
          },
          "failureReason": "sample",
          "failureKind": "transport",
          "dropped": "sample",
          "heardAt": 0,
          "attemptOf": "sample",
          "attemptIndex": 0,
          "attemptSelection": {
            "engineGroupId": "sample",
            "candidateIds": [
              "sample"
            ],
            "proposedId": "sample",
            "outcome": "act",
            "reasons": "sample",
            "decisionId": "sample",
            "pickedId": "sample"
          },
          "attemptUnits": [
            {
              "id": "sample",
              "groupId": "sample",
              "title": "sample",
              "goal": "sample",
              "brief": "sample",
              "role": "implement",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0,
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "status": "pending",
              "agentIds": [
                "sample"
              ],
              "activeAgentId": "sample",
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "nudges": [
                {
                  "id": "sample",
                  "checkId": "sample",
                  "at": 0,
                  "kinds": [
                    "unmet"
                  ],
                  "criterionIds": [
                    "sample"
                  ],
                  "text": "sample",
                  "delivery": "hold",
                  "agentId": "sample",
                  "consumedAt": 0
                }
              ],
              "fixRounds": 0,
              "freshAgents": 0,
              "transportRetries": 0,
              "touchedPaths": [
                "sample"
              ],
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "answer": "sample",
              "lastOutput": "sample",
              "readEvidence": [
                {
                  "path": "sample",
                  "returnedRanges": [
                    "sample"
                  ],
                  "returnedLines": 0,
                  "returnedContent": "sample",
                  "contentKind": "declared-reference"
                }
              ],
              "commandEvidence": [
                {
                  "agentId": "sample",
                  "callId": "sample",
                  "turn": 0,
                  "callIndex": 0,
                  "command": "sample",
                  "success": false,
                  "head": "sample"
                }
              ],
              "lastReport": {
                "version": 1,
                "summary": "sample",
                "filesCreated": [
                  "sample"
                ],
                "filesModified": [
                  "sample"
                ],
                "filesDeleted": [
                  "sample"
                ],
                "archetype": "engineer",
                "gatheredContext": [
                  "sample"
                ],
                "plannedActions": [
                  "sample"
                ],
                "appliedChanges": [
                  "sample"
                ],
                "decisions": [
                  {
                    "what": "sample",
                    "why": "sample"
                  }
                ],
                "issues": [
                  "sample"
                ],
                "uncertainties": [
                  "sample"
                ]
              },
              "failureReason": "sample",
              "failureKind": "transport",
              "dropped": "sample",
              "heardAt": 0,
              "attemptOf": "sample",
              "attemptIndex": 0,
              "attemptSelection": {
                "engineGroupId": "sample",
                "candidateIds": [
                  "sample"
                ],
                "proposedId": "sample",
                "outcome": "act",
                "reasons": "sample",
                "decisionId": "sample",
                "pickedId": "sample"
              }
            }
          ]
        }
      ],
      "shape": {
        "forbids_delegation": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "requests_parallel_agents": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "forbids_writing": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "asks_for_attempts": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "project_review": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "decisionIds": [
          "sample"
        ]
      },
      "status": "queued",
      "statusBeforeOwner": "queued",
      "resumeFrom": "queued",
      "checks": [
        {
          "id": "sample",
          "at": 0,
          "trigger": "turn-end",
          "claims": {
            "kind": "files_verified",
            "summary": "sample"
          },
          "gates": [
            {
              "gate": "sample",
              "passed": false,
              "output": "sample",
              "durationMs": 0,
              "skipped": false,
              "outcome": "passed",
              "required": false,
              "reason": "sample",
              "completion": {
                "kind": "command-exit",
                "exitCode": 0
              },
              "provenance": {
                "sourceBefore": "sample",
                "sourceAfter": "sample",
                "definitionBefore": "sample",
                "definitionAfter": "sample",
                "root": "sample",
                "scope": [
                  "sample"
                ]
              },
              "backend": "bubblewrap"
            }
          ],
          "goal": {
            "probabilityUnmet": 0,
            "verdict": "met",
            "outcome": "act"
          },
          "quality": {
            "placeholder": {
              "verdict": "yes",
              "outcome": "act"
            },
            "tests_weakened": {
              "verdict": "yes",
              "outcome": "act"
            },
            "breaks_existing": {
              "verdict": "yes",
              "outcome": "act"
            },
            "out_of_scope": {
              "verdict": "yes",
              "outcome": "act"
            },
            "hidden_failure": {
              "verdict": "yes",
              "outcome": "act"
            },
            "unsupported_claims": {
              "verdict": "yes",
              "outcome": "act"
            }
          },
          "result": "pass",
          "problems": [
            "unmet"
          ],
          "qualityProblems": [
            "placeholder"
          ],
          "decisionIds": [
            "sample"
          ],
          "notJudged": "sample",
          "evidenceDigest": "sample",
          "reviewedFiles": [
            {
              "path": "sample",
              "sha256": "sample"
            }
          ]
        }
      ],
      "fixRounds": 0,
      "escalations": [
        {
          "id": "sample",
          "at": 0,
          "scope": "plan",
          "targetId": "sample",
          "reason": "plan-unresolved",
          "question": "sample",
          "unmetCriterionIds": [
            "sample"
          ],
          "decisionIds": [
            "sample"
          ],
          "failurePause": true,
          "recheckPending": {
            "summary": "sample"
          },
          "resolvedAt": 0,
          "reply": {
            "text": "sample",
            "reading": "approve",
            "outcome": "act",
            "decisionId": "sample"
          }
        }
      ],
      "decisions": [
        {
          "id": "sample",
          "at": 0,
          "action": "created",
          "targetId": "sample",
          "reason": "sample",
          "decisionIds": [
            "sample"
          ],
          "route": {
            "model": "sample",
            "provider": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "reasoningEffort": "sample",
            "reason": "sample"
          },
          "record": {
            "kind": "fix-scheduled"
          }
        }
      ],
      "usage": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "llmCallCount": 0,
        "turnCount": 0,
        "toolCallCount": 0,
        "costUsd": 0,
        "costState": "priced",
        "costSource": "user",
        "pricingAsOf": "sample"
      },
      "judgmentUsage": {
        "calls": 0,
        "inputTokens": 0,
        "outputTokens": 0
      },
      "plannerAgentIds": [
        "sample"
      ],
      "agentUsage": {},
      "answer": "sample",
      "statusLine": "sample",
      "planningPhase": "sample",
      "commit": {
        "status": "committed",
        "hash": "sample",
        "note": "sample"
      },
      "budgetSetByOwner": false,
      "heldChange": {
        "at": 0,
        "step": "sample",
        "said": "sample"
      },
      "failureKind": "transport",
      "error": "sample",
      "createdAt": 0,
      "completedAt": 0,
      "statusChangedAt": 0
    }
  },
  "contracts.list": {
    "methodId": "contracts.list",
    "http": {
      "method": "GET",
      "path": "/api/contracts"
    },
    "status": 200,
    "body": {
      "contracts": [
        {
          "originalSource": {
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "conversationContext": [
              {
                "role": "user",
                "content": "sample"
              }
            ],
            "selectedDiffContext": {
              "kind": "session",
              "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "fileIndex": 0,
              "hunkIndex": 0,
              "unifiedDiff": "sample",
              "provenance": {
                "kind": "session",
                "sessionId": "sample",
                "baselineCheckpointId": "sample",
                "latestCheckpointId": "sample"
              }
            }
          },
          "taskEvidence": "sample",
          "reviewInventory": {
            "paths": [
              "sample"
            ],
            "source": "git",
            "errors": [
              "sample"
            ]
          },
          "reviewExclusions": [
            {
              "files": [
                "sample"
              ],
              "reason": "sample"
            }
          ],
          "nativeSource": {
            "sourceId": "sample",
            "sourceRevision": "sample",
            "inputRevision": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "attachments": [
              {
                "artifactId": "sample",
                "label": "sample",
                "filename": "sample",
                "mimeType": "sample",
                "sizeBytes": 0
              }
            ]
          },
          "nativeDecisions": {
            "schemaVersion": 1,
            "history": [
              {
                "schemaVersion": 1,
                "stage": "shape",
                "targetId": "sample",
                "decision": {
                  "schemaVersion": 1,
                  "decisionId": "sample",
                  "binding": {
                    "sourceId": "sample",
                    "inputRevision": "sample",
                    "actionId": "sample",
                    "actionRevision": "sample",
                    "authorityId": "sample",
                    "authorityRevision": "sample",
                    "scopeId": "sample",
                    "scopeRevision": "sample"
                  },
                  "judgmentDecisionIds": [
                    "sample"
                  ],
                  "evidence": [
                    {
                      "id": "sample",
                      "revision": "sample"
                    }
                  ],
                  "summary": "sample",
                  "outcome": "act"
                },
                "operationRevision": "sample"
              }
            ],
            "pending": {},
            "spent": {},
            "plannerOutputs": {},
            "attemptChoices": {},
            "attemptedChoices": {}
          },
          "nativeProgress": {
            "schemaVersion": 1,
            "state": "deciding",
            "stage": "sample",
            "targetId": "sample",
            "until": {
              "id": "sample",
              "revision": "sample"
            }
          },
          "nativeWaiting": {
            "schemaVersion": 1,
            "requests": [
              {
                "logicalRequestId": "sample",
                "attempt": {
                  "attempt": 0,
                  "endpointIndex": 0,
                  "dispatched": false,
                  "endpointKind": "hosted",
                  "requestedModel": "sample",
                  "latencyMs": 0,
                  "outcome": "answered",
                  "requestId": "sample",
                  "status": 0
                },
                "elapsedMs": 0,
                "nextDelayMs": 0
              }
            ]
          },
          "durableAdmission": {
            "schemaVersion": 1,
            "key": {
              "workId": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "attemptId": "sample"
            },
            "binding": {
              "sourceId": "sample",
              "inputRevision": "sample",
              "actionId": "sample",
              "actionRevision": "sample",
              "authorityId": "sample",
              "authorityRevision": "sample",
              "scopeId": "sample",
              "scopeRevision": "sample"
            },
            "input": {
              "ask": "sample",
              "sessionId": "sample",
              "origin": "turn",
              "projectRoot": "sample",
              "nativeSource": {
                "sourceId": "sample",
                "sourceRevision": "sample",
                "inputRevision": "sample",
                "criteriaId": "sample",
                "criteriaRevision": "sample",
                "goal": "sample",
                "criteria": [
                  "sample"
                ],
                "attachments": [
                  {
                    "artifactId": "sample",
                    "label": "sample",
                    "filename": "sample",
                    "mimeType": "sample",
                    "sizeBytes": 0
                  }
                ]
              },
              "proposedUnits": [
                {
                  "task": "sample",
                  "template": "sample"
                }
              ],
              "parentAgentId": "sample",
              "budget": {
                "maxTokens": 0,
                "maxCostUsd": 0
              },
              "isolation": "auto",
              "selectedModel": {
                "id": "sample",
                "provider": "sample",
                "registryKey": "sample",
                "displayName": "sample"
              },
              "taskEvidence": "sample"
            },
            "contractId": "sample",
            "ownerAgentId": "sample",
            "payloadRevision": "sample"
          },
          "durableLaunchState": "prepared",
          "inputSnapshot": {
            "version": 1,
            "id": "sample",
            "sourceRoot": "sample",
            "sourceIdentity": "sample",
            "gitIdentity": "sample",
            "ownerHead": "sample",
            "ownerRef": "sample",
            "indexFingerprint": "sample",
            "inputTree": "sample",
            "inputCommit": "sample",
            "capturedAt": 0,
            "dirty": false,
            "exclusions": [
              "sample"
            ],
            "files": [
              {
                "path": "sample",
                "kind": "file",
                "mode": "100644",
                "oid": "sample",
                "identity": "sample",
                "digest": "sample"
              }
            ]
          },
          "id": "sample",
          "schemaVersion": 0,
          "sessionId": "sample",
          "origin": "turn",
          "clientOrigin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "ownerPrincipalId": "sample",
          "sessionCreatedForDispatch": false,
          "ask": "sample",
          "selectedModel": {
            "id": "sample",
            "provider": "sample",
            "registryKey": "sample",
            "displayName": "sample"
          },
          "ownerAgentId": "sample",
          "parentAgentId": "sample",
          "projectRoot": "sample",
          "isolation": "worktree",
          "requestedIsolation": "auto",
          "branch": "sample",
          "worktreePath": "sample",
          "baseBranch": "sample",
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "sessionMode": false,
          "proposedUnits": [
            {
              "task": "sample",
              "template": "sample"
            }
          ],
          "draftPlan": {
            "goal": "sample",
            "units": [
              {
                "id": "sample",
                "title": "sample",
                "brief": "sample",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0
              }
            ]
          },
          "budget": {
            "maxTokens": 0,
            "maxCostUsd": 0
          },
          "goal": "sample",
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "groups": [
            {
              "id": "sample",
              "title": "sample",
              "goal": "sample",
              "kind": "work",
              "repairs": {
                "scope": "unit",
                "targetId": "sample",
                "criterionIds": [
                  "sample"
                ],
                "conflict": {
                  "branch": "sample",
                  "files": [
                    "sample"
                  ]
                }
              },
              "dependsOn": [
                "sample"
              ],
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "unitIds": [
                "sample"
              ],
              "status": "pending",
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "fixRounds": 0,
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              }
            }
          ],
          "units": [
            {
              "id": "sample",
              "groupId": "sample",
              "title": "sample",
              "goal": "sample",
              "brief": "sample",
              "role": "implement",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0,
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "status": "pending",
              "agentIds": [
                "sample"
              ],
              "activeAgentId": "sample",
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "nudges": [
                {
                  "id": "sample",
                  "checkId": "sample",
                  "at": 0,
                  "kinds": [
                    "unmet"
                  ],
                  "criterionIds": [
                    "sample"
                  ],
                  "text": "sample",
                  "delivery": "hold",
                  "agentId": "sample",
                  "consumedAt": 0
                }
              ],
              "fixRounds": 0,
              "freshAgents": 0,
              "transportRetries": 0,
              "touchedPaths": [
                "sample"
              ],
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "answer": "sample",
              "lastOutput": "sample",
              "readEvidence": [
                {
                  "path": "sample",
                  "returnedRanges": [
                    "sample"
                  ],
                  "returnedLines": 0,
                  "returnedContent": "sample",
                  "contentKind": "declared-reference"
                }
              ],
              "commandEvidence": [
                {
                  "agentId": "sample",
                  "callId": "sample",
                  "turn": 0,
                  "callIndex": 0,
                  "command": "sample",
                  "success": false,
                  "head": "sample"
                }
              ],
              "lastReport": {
                "version": 1,
                "summary": "sample",
                "filesCreated": [
                  "sample"
                ],
                "filesModified": [
                  "sample"
                ],
                "filesDeleted": [
                  "sample"
                ],
                "archetype": "engineer",
                "gatheredContext": [
                  "sample"
                ],
                "plannedActions": [
                  "sample"
                ],
                "appliedChanges": [
                  "sample"
                ],
                "decisions": [
                  {
                    "what": "sample",
                    "why": "sample"
                  }
                ],
                "issues": [
                  "sample"
                ],
                "uncertainties": [
                  "sample"
                ]
              },
              "failureReason": "sample",
              "failureKind": "transport",
              "dropped": "sample",
              "heardAt": 0,
              "attemptOf": "sample",
              "attemptIndex": 0,
              "attemptSelection": {
                "engineGroupId": "sample",
                "candidateIds": [
                  "sample"
                ],
                "proposedId": "sample",
                "outcome": "act",
                "reasons": "sample",
                "decisionId": "sample",
                "pickedId": "sample"
              },
              "attemptUnits": [
                {
                  "id": "sample",
                  "groupId": "sample",
                  "title": "sample",
                  "goal": "sample",
                  "brief": "sample",
                  "role": "implement",
                  "dependsOn": [
                    "sample"
                  ],
                  "files": [
                    "sample"
                  ],
                  "attempts": 0,
                  "criteria": [
                    {
                      "id": "sample",
                      "text": "sample",
                      "origin": "stated",
                      "quote": "sample",
                      "serves": [
                        "sample"
                      ],
                      "contribution": {
                        "kind": "outcome",
                        "reason": "sample",
                        "verification": "sample"
                      },
                      "disposition": "judged",
                      "dispositionReason": "sample",
                      "status": "unread",
                      "readings": [
                        {
                          "checkId": "sample",
                          "at": 0,
                          "probabilityUnmet": 0,
                          "verdict": "met",
                          "outcome": "act",
                          "severity": "critical",
                          "decisionId": "sample",
                          "severityDecisionId": "sample",
                          "rationale": "sample"
                        }
                      ]
                    }
                  ],
                  "status": "pending",
                  "agentIds": [
                    "sample"
                  ],
                  "activeAgentId": "sample",
                  "route": {
                    "model": "sample",
                    "provider": "sample",
                    "fallbackModels": [
                      "sample"
                    ],
                    "routing": {
                      "providerSelection": "inherit-current",
                      "providerFailurePolicy": "ordered-fallbacks",
                      "fallbackModels": [
                        "sample"
                      ]
                    },
                    "reasoningEffort": "sample",
                    "reason": "sample"
                  },
                  "checks": [
                    {
                      "id": "sample",
                      "at": 0,
                      "trigger": "turn-end",
                      "claims": {
                        "kind": "files_verified",
                        "summary": "sample"
                      },
                      "gates": [
                        {
                          "gate": "sample",
                          "passed": false,
                          "output": "sample",
                          "durationMs": 0,
                          "skipped": false,
                          "outcome": "passed",
                          "required": false,
                          "reason": "sample",
                          "completion": {
                            "kind": "command-exit",
                            "exitCode": 0
                          },
                          "provenance": {
                            "sourceBefore": "sample",
                            "sourceAfter": "sample",
                            "definitionBefore": "sample",
                            "definitionAfter": "sample",
                            "root": "sample",
                            "scope": [
                              "sample"
                            ]
                          },
                          "backend": "bubblewrap"
                        }
                      ],
                      "goal": {
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act"
                      },
                      "quality": {
                        "placeholder": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "tests_weakened": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "breaks_existing": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "out_of_scope": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "hidden_failure": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "unsupported_claims": {
                          "verdict": "yes",
                          "outcome": "act"
                        }
                      },
                      "result": "pass",
                      "problems": [
                        "unmet"
                      ],
                      "qualityProblems": [
                        "placeholder"
                      ],
                      "decisionIds": [
                        "sample"
                      ],
                      "notJudged": "sample",
                      "evidenceDigest": "sample",
                      "reviewedFiles": [
                        {
                          "path": "sample",
                          "sha256": "sample"
                        }
                      ]
                    }
                  ],
                  "nudges": [
                    {
                      "id": "sample",
                      "checkId": "sample",
                      "at": 0,
                      "kinds": [
                        "unmet"
                      ],
                      "criterionIds": [
                        "sample"
                      ],
                      "text": "sample",
                      "delivery": "hold",
                      "agentId": "sample",
                      "consumedAt": 0
                    }
                  ],
                  "fixRounds": 0,
                  "freshAgents": 0,
                  "transportRetries": 0,
                  "touchedPaths": [
                    "sample"
                  ],
                  "baseline": {
                    "version": 2,
                    "head": "sample",
                    "dirty": {}
                  },
                  "usage": {
                    "inputTokens": 0,
                    "outputTokens": 0,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                    "reasoningTokens": 0,
                    "llmCallCount": 0,
                    "turnCount": 0,
                    "toolCallCount": 0,
                    "costUsd": 0,
                    "costState": "priced",
                    "costSource": "user",
                    "pricingAsOf": "sample"
                  },
                  "answer": "sample",
                  "lastOutput": "sample",
                  "readEvidence": [
                    {
                      "path": "sample",
                      "returnedRanges": [
                        "sample"
                      ],
                      "returnedLines": 0,
                      "returnedContent": "sample",
                      "contentKind": "declared-reference"
                    }
                  ],
                  "commandEvidence": [
                    {
                      "agentId": "sample",
                      "callId": "sample",
                      "turn": 0,
                      "callIndex": 0,
                      "command": "sample",
                      "success": false,
                      "head": "sample"
                    }
                  ],
                  "lastReport": {
                    "version": 1,
                    "summary": "sample",
                    "filesCreated": [
                      "sample"
                    ],
                    "filesModified": [
                      "sample"
                    ],
                    "filesDeleted": [
                      "sample"
                    ],
                    "archetype": "engineer",
                    "gatheredContext": [
                      "sample"
                    ],
                    "plannedActions": [
                      "sample"
                    ],
                    "appliedChanges": [
                      "sample"
                    ],
                    "decisions": [
                      {
                        "what": "sample",
                        "why": "sample"
                      }
                    ],
                    "issues": [
                      "sample"
                    ],
                    "uncertainties": [
                      "sample"
                    ]
                  },
                  "failureReason": "sample",
                  "failureKind": "transport",
                  "dropped": "sample",
                  "heardAt": 0,
                  "attemptOf": "sample",
                  "attemptIndex": 0,
                  "attemptSelection": {
                    "engineGroupId": "sample",
                    "candidateIds": [
                      "sample"
                    ],
                    "proposedId": "sample",
                    "outcome": "act",
                    "reasons": "sample",
                    "decisionId": "sample",
                    "pickedId": "sample"
                  }
                }
              ]
            }
          ],
          "shape": {
            "forbids_delegation": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "requests_parallel_agents": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "forbids_writing": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "asks_for_attempts": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "project_review": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "decisionIds": [
              "sample"
            ]
          },
          "status": "queued",
          "statusBeforeOwner": "queued",
          "resumeFrom": "queued",
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "fixRounds": 0,
          "escalations": [
            {
              "id": "sample",
              "at": 0,
              "scope": "plan",
              "targetId": "sample",
              "reason": "plan-unresolved",
              "question": "sample",
              "unmetCriterionIds": [
                "sample"
              ],
              "decisionIds": [
                "sample"
              ],
              "failurePause": true,
              "recheckPending": {
                "summary": "sample"
              },
              "resolvedAt": 0,
              "reply": {
                "text": "sample",
                "reading": "approve",
                "outcome": "act",
                "decisionId": "sample"
              }
            }
          ],
          "decisions": [
            {
              "id": "sample",
              "at": 0,
              "action": "created",
              "targetId": "sample",
              "reason": "sample",
              "decisionIds": [
                "sample"
              ],
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "record": {
                "kind": "fix-scheduled"
              }
            }
          ],
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "judgmentUsage": {
            "calls": 0,
            "inputTokens": 0,
            "outputTokens": 0
          },
          "plannerAgentIds": [
            "sample"
          ],
          "agentUsage": {},
          "answer": "sample",
          "statusLine": "sample",
          "planningPhase": "sample",
          "commit": {
            "status": "committed",
            "hash": "sample",
            "note": "sample"
          },
          "budgetSetByOwner": false,
          "heldChange": {
            "at": 0,
            "step": "sample",
            "said": "sample"
          },
          "failureKind": "transport",
          "error": "sample",
          "createdAt": 0,
          "completedAt": 0,
          "statusChangedAt": 0
        }
      ]
    }
  },
  "contracts.remove": {
    "methodId": "contracts.remove",
    "http": null,
    "status": 200,
    "body": {
      "removed": false
    }
  },
  "contracts.reply": {
    "methodId": "contracts.reply",
    "http": {
      "method": "POST",
      "path": "/api/contracts/{contractId}/reply"
    },
    "status": 200,
    "body": {
      "escalationId": "sample",
      "reading": "approve",
      "outcome": "act",
      "action": "approved",
      "nextEscalationId": "sample"
    }
  },
  "contracts.retryUnit": {
    "methodId": "contracts.retryUnit",
    "http": null,
    "status": 200,
    "body": {
      "outcome": "restarted",
      "reason": "sample"
    }
  },
  "contracts.start": {
    "methodId": "contracts.start",
    "http": {
      "method": "POST",
      "path": "/api/contracts"
    },
    "status": 200,
    "body": {
      "contract": {
        "originalSource": {
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "conversationContext": [
            {
              "role": "user",
              "content": "sample"
            }
          ],
          "selectedDiffContext": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0,
            "unifiedDiff": "sample",
            "provenance": {
              "kind": "session",
              "sessionId": "sample",
              "baselineCheckpointId": "sample",
              "latestCheckpointId": "sample"
            }
          }
        },
        "taskEvidence": "sample",
        "reviewInventory": {
          "paths": [
            "sample"
          ],
          "source": "git",
          "errors": [
            "sample"
          ]
        },
        "reviewExclusions": [
          {
            "files": [
              "sample"
            ],
            "reason": "sample"
          }
        ],
        "nativeSource": {
          "sourceId": "sample",
          "sourceRevision": "sample",
          "inputRevision": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "attachments": [
            {
              "artifactId": "sample",
              "label": "sample",
              "filename": "sample",
              "mimeType": "sample",
              "sizeBytes": 0
            }
          ]
        },
        "nativeDecisions": {
          "schemaVersion": 1,
          "history": [
            {
              "schemaVersion": 1,
              "stage": "shape",
              "targetId": "sample",
              "decision": {
                "schemaVersion": 1,
                "decisionId": "sample",
                "binding": {
                  "sourceId": "sample",
                  "inputRevision": "sample",
                  "actionId": "sample",
                  "actionRevision": "sample",
                  "authorityId": "sample",
                  "authorityRevision": "sample",
                  "scopeId": "sample",
                  "scopeRevision": "sample"
                },
                "judgmentDecisionIds": [
                  "sample"
                ],
                "evidence": [
                  {
                    "id": "sample",
                    "revision": "sample"
                  }
                ],
                "summary": "sample",
                "outcome": "act"
              },
              "operationRevision": "sample"
            }
          ],
          "pending": {},
          "spent": {},
          "plannerOutputs": {},
          "attemptChoices": {},
          "attemptedChoices": {}
        },
        "nativeProgress": {
          "schemaVersion": 1,
          "state": "deciding",
          "stage": "sample",
          "targetId": "sample",
          "until": {
            "id": "sample",
            "revision": "sample"
          }
        },
        "nativeWaiting": {
          "schemaVersion": 1,
          "requests": [
            {
              "logicalRequestId": "sample",
              "attempt": {
                "attempt": 0,
                "endpointIndex": 0,
                "dispatched": false,
                "endpointKind": "hosted",
                "requestedModel": "sample",
                "latencyMs": 0,
                "outcome": "answered",
                "requestId": "sample",
                "status": 0
              },
              "elapsedMs": 0,
              "nextDelayMs": 0
            }
          ]
        },
        "durableAdmission": {
          "schemaVersion": 1,
          "key": {
            "workId": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "attemptId": "sample"
          },
          "binding": {
            "sourceId": "sample",
            "inputRevision": "sample",
            "actionId": "sample",
            "actionRevision": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopeId": "sample",
            "scopeRevision": "sample"
          },
          "input": {
            "ask": "sample",
            "sessionId": "sample",
            "origin": "turn",
            "projectRoot": "sample",
            "nativeSource": {
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputRevision": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "goal": "sample",
              "criteria": [
                "sample"
              ],
              "attachments": [
                {
                  "artifactId": "sample",
                  "label": "sample",
                  "filename": "sample",
                  "mimeType": "sample",
                  "sizeBytes": 0
                }
              ]
            },
            "proposedUnits": [
              {
                "task": "sample",
                "template": "sample"
              }
            ],
            "parentAgentId": "sample",
            "budget": {
              "maxTokens": 0,
              "maxCostUsd": 0
            },
            "isolation": "auto",
            "selectedModel": {
              "id": "sample",
              "provider": "sample",
              "registryKey": "sample",
              "displayName": "sample"
            },
            "taskEvidence": "sample"
          },
          "contractId": "sample",
          "ownerAgentId": "sample",
          "payloadRevision": "sample"
        },
        "durableLaunchState": "prepared",
        "inputSnapshot": {
          "version": 1,
          "id": "sample",
          "sourceRoot": "sample",
          "sourceIdentity": "sample",
          "gitIdentity": "sample",
          "ownerHead": "sample",
          "ownerRef": "sample",
          "indexFingerprint": "sample",
          "inputTree": "sample",
          "inputCommit": "sample",
          "capturedAt": 0,
          "dirty": false,
          "exclusions": [
            "sample"
          ],
          "files": [
            {
              "path": "sample",
              "kind": "file",
              "mode": "100644",
              "oid": "sample",
              "identity": "sample",
              "digest": "sample"
            }
          ]
        },
        "id": "sample",
        "schemaVersion": 0,
        "sessionId": "sample",
        "origin": "turn",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "ownerPrincipalId": "sample",
        "sessionCreatedForDispatch": false,
        "ask": "sample",
        "selectedModel": {
          "id": "sample",
          "provider": "sample",
          "registryKey": "sample",
          "displayName": "sample"
        },
        "ownerAgentId": "sample",
        "parentAgentId": "sample",
        "projectRoot": "sample",
        "isolation": "worktree",
        "requestedIsolation": "auto",
        "branch": "sample",
        "worktreePath": "sample",
        "baseBranch": "sample",
        "baseline": {
          "version": 2,
          "head": "sample",
          "dirty": {}
        },
        "sessionMode": false,
        "proposedUnits": [
          {
            "task": "sample",
            "template": "sample"
          }
        ],
        "draftPlan": {
          "goal": "sample",
          "units": [
            {
              "id": "sample",
              "title": "sample",
              "brief": "sample",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0
            }
          ]
        },
        "budget": {
          "maxTokens": 0,
          "maxCostUsd": 0
        },
        "goal": "sample",
        "criteria": [
          {
            "id": "sample",
            "text": "sample",
            "origin": "stated",
            "quote": "sample",
            "serves": [
              "sample"
            ],
            "contribution": {
              "kind": "outcome",
              "reason": "sample",
              "verification": "sample"
            },
            "disposition": "judged",
            "dispositionReason": "sample",
            "status": "unread",
            "readings": [
              {
                "checkId": "sample",
                "at": 0,
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act",
                "severity": "critical",
                "decisionId": "sample",
                "severityDecisionId": "sample",
                "rationale": "sample"
              }
            ]
          }
        ],
        "groups": [
          {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "kind": "work",
            "repairs": {
              "scope": "unit",
              "targetId": "sample",
              "criterionIds": [
                "sample"
              ],
              "conflict": {
                "branch": "sample",
                "files": [
                  "sample"
                ]
              }
            },
            "dependsOn": [
              "sample"
            ],
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "unitIds": [
              "sample"
            ],
            "status": "pending",
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "fixRounds": 0,
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            }
          }
        ],
        "units": [
          {
            "id": "sample",
            "groupId": "sample",
            "title": "sample",
            "goal": "sample",
            "brief": "sample",
            "role": "implement",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0,
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "status": "pending",
            "agentIds": [
              "sample"
            ],
            "activeAgentId": "sample",
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "nudges": [
              {
                "id": "sample",
                "checkId": "sample",
                "at": 0,
                "kinds": [
                  "unmet"
                ],
                "criterionIds": [
                  "sample"
                ],
                "text": "sample",
                "delivery": "hold",
                "agentId": "sample",
                "consumedAt": 0
              }
            ],
            "fixRounds": 0,
            "freshAgents": 0,
            "transportRetries": 0,
            "touchedPaths": [
              "sample"
            ],
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "answer": "sample",
            "lastOutput": "sample",
            "readEvidence": [
              {
                "path": "sample",
                "returnedRanges": [
                  "sample"
                ],
                "returnedLines": 0,
                "returnedContent": "sample",
                "contentKind": "declared-reference"
              }
            ],
            "commandEvidence": [
              {
                "agentId": "sample",
                "callId": "sample",
                "turn": 0,
                "callIndex": 0,
                "command": "sample",
                "success": false,
                "head": "sample"
              }
            ],
            "lastReport": {
              "version": 1,
              "summary": "sample",
              "filesCreated": [
                "sample"
              ],
              "filesModified": [
                "sample"
              ],
              "filesDeleted": [
                "sample"
              ],
              "archetype": "engineer",
              "gatheredContext": [
                "sample"
              ],
              "plannedActions": [
                "sample"
              ],
              "appliedChanges": [
                "sample"
              ],
              "decisions": [
                {
                  "what": "sample",
                  "why": "sample"
                }
              ],
              "issues": [
                "sample"
              ],
              "uncertainties": [
                "sample"
              ]
            },
            "failureReason": "sample",
            "failureKind": "transport",
            "dropped": "sample",
            "heardAt": 0,
            "attemptOf": "sample",
            "attemptIndex": 0,
            "attemptSelection": {
              "engineGroupId": "sample",
              "candidateIds": [
                "sample"
              ],
              "proposedId": "sample",
              "outcome": "act",
              "reasons": "sample",
              "decisionId": "sample",
              "pickedId": "sample"
            },
            "attemptUnits": [
              {
                "id": "sample",
                "groupId": "sample",
                "title": "sample",
                "goal": "sample",
                "brief": "sample",
                "role": "implement",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0,
                "criteria": [
                  {
                    "id": "sample",
                    "text": "sample",
                    "origin": "stated",
                    "quote": "sample",
                    "serves": [
                      "sample"
                    ],
                    "contribution": {
                      "kind": "outcome",
                      "reason": "sample",
                      "verification": "sample"
                    },
                    "disposition": "judged",
                    "dispositionReason": "sample",
                    "status": "unread",
                    "readings": [
                      {
                        "checkId": "sample",
                        "at": 0,
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act",
                        "severity": "critical",
                        "decisionId": "sample",
                        "severityDecisionId": "sample",
                        "rationale": "sample"
                      }
                    ]
                  }
                ],
                "status": "pending",
                "agentIds": [
                  "sample"
                ],
                "activeAgentId": "sample",
                "route": {
                  "model": "sample",
                  "provider": "sample",
                  "fallbackModels": [
                    "sample"
                  ],
                  "routing": {
                    "providerSelection": "inherit-current",
                    "providerFailurePolicy": "ordered-fallbacks",
                    "fallbackModels": [
                      "sample"
                    ]
                  },
                  "reasoningEffort": "sample",
                  "reason": "sample"
                },
                "checks": [
                  {
                    "id": "sample",
                    "at": 0,
                    "trigger": "turn-end",
                    "claims": {
                      "kind": "files_verified",
                      "summary": "sample"
                    },
                    "gates": [
                      {
                        "gate": "sample",
                        "passed": false,
                        "output": "sample",
                        "durationMs": 0,
                        "skipped": false,
                        "outcome": "passed",
                        "required": false,
                        "reason": "sample",
                        "completion": {
                          "kind": "command-exit",
                          "exitCode": 0
                        },
                        "provenance": {
                          "sourceBefore": "sample",
                          "sourceAfter": "sample",
                          "definitionBefore": "sample",
                          "definitionAfter": "sample",
                          "root": "sample",
                          "scope": [
                            "sample"
                          ]
                        },
                        "backend": "bubblewrap"
                      }
                    ],
                    "goal": {
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act"
                    },
                    "quality": {
                      "placeholder": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "tests_weakened": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "breaks_existing": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "out_of_scope": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "hidden_failure": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "unsupported_claims": {
                        "verdict": "yes",
                        "outcome": "act"
                      }
                    },
                    "result": "pass",
                    "problems": [
                      "unmet"
                    ],
                    "qualityProblems": [
                      "placeholder"
                    ],
                    "decisionIds": [
                      "sample"
                    ],
                    "notJudged": "sample",
                    "evidenceDigest": "sample",
                    "reviewedFiles": [
                      {
                        "path": "sample",
                        "sha256": "sample"
                      }
                    ]
                  }
                ],
                "nudges": [
                  {
                    "id": "sample",
                    "checkId": "sample",
                    "at": 0,
                    "kinds": [
                      "unmet"
                    ],
                    "criterionIds": [
                      "sample"
                    ],
                    "text": "sample",
                    "delivery": "hold",
                    "agentId": "sample",
                    "consumedAt": 0
                  }
                ],
                "fixRounds": 0,
                "freshAgents": 0,
                "transportRetries": 0,
                "touchedPaths": [
                  "sample"
                ],
                "baseline": {
                  "version": 2,
                  "head": "sample",
                  "dirty": {}
                },
                "usage": {
                  "inputTokens": 0,
                  "outputTokens": 0,
                  "cacheReadTokens": 0,
                  "cacheWriteTokens": 0,
                  "reasoningTokens": 0,
                  "llmCallCount": 0,
                  "turnCount": 0,
                  "toolCallCount": 0,
                  "costUsd": 0,
                  "costState": "priced",
                  "costSource": "user",
                  "pricingAsOf": "sample"
                },
                "answer": "sample",
                "lastOutput": "sample",
                "readEvidence": [
                  {
                    "path": "sample",
                    "returnedRanges": [
                      "sample"
                    ],
                    "returnedLines": 0,
                    "returnedContent": "sample",
                    "contentKind": "declared-reference"
                  }
                ],
                "commandEvidence": [
                  {
                    "agentId": "sample",
                    "callId": "sample",
                    "turn": 0,
                    "callIndex": 0,
                    "command": "sample",
                    "success": false,
                    "head": "sample"
                  }
                ],
                "lastReport": {
                  "version": 1,
                  "summary": "sample",
                  "filesCreated": [
                    "sample"
                  ],
                  "filesModified": [
                    "sample"
                  ],
                  "filesDeleted": [
                    "sample"
                  ],
                  "archetype": "engineer",
                  "gatheredContext": [
                    "sample"
                  ],
                  "plannedActions": [
                    "sample"
                  ],
                  "appliedChanges": [
                    "sample"
                  ],
                  "decisions": [
                    {
                      "what": "sample",
                      "why": "sample"
                    }
                  ],
                  "issues": [
                    "sample"
                  ],
                  "uncertainties": [
                    "sample"
                  ]
                },
                "failureReason": "sample",
                "failureKind": "transport",
                "dropped": "sample",
                "heardAt": 0,
                "attemptOf": "sample",
                "attemptIndex": 0,
                "attemptSelection": {
                  "engineGroupId": "sample",
                  "candidateIds": [
                    "sample"
                  ],
                  "proposedId": "sample",
                  "outcome": "act",
                  "reasons": "sample",
                  "decisionId": "sample",
                  "pickedId": "sample"
                }
              }
            ]
          }
        ],
        "shape": {
          "forbids_delegation": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "requests_parallel_agents": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "forbids_writing": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "asks_for_attempts": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "project_review": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "decisionIds": [
            "sample"
          ]
        },
        "status": "queued",
        "statusBeforeOwner": "queued",
        "resumeFrom": "queued",
        "checks": [
          {
            "id": "sample",
            "at": 0,
            "trigger": "turn-end",
            "claims": {
              "kind": "files_verified",
              "summary": "sample"
            },
            "gates": [
              {
                "gate": "sample",
                "passed": false,
                "output": "sample",
                "durationMs": 0,
                "skipped": false,
                "outcome": "passed",
                "required": false,
                "reason": "sample",
                "completion": {
                  "kind": "command-exit",
                  "exitCode": 0
                },
                "provenance": {
                  "sourceBefore": "sample",
                  "sourceAfter": "sample",
                  "definitionBefore": "sample",
                  "definitionAfter": "sample",
                  "root": "sample",
                  "scope": [
                    "sample"
                  ]
                },
                "backend": "bubblewrap"
              }
            ],
            "goal": {
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act"
            },
            "quality": {
              "placeholder": {
                "verdict": "yes",
                "outcome": "act"
              },
              "tests_weakened": {
                "verdict": "yes",
                "outcome": "act"
              },
              "breaks_existing": {
                "verdict": "yes",
                "outcome": "act"
              },
              "out_of_scope": {
                "verdict": "yes",
                "outcome": "act"
              },
              "hidden_failure": {
                "verdict": "yes",
                "outcome": "act"
              },
              "unsupported_claims": {
                "verdict": "yes",
                "outcome": "act"
              }
            },
            "result": "pass",
            "problems": [
              "unmet"
            ],
            "qualityProblems": [
              "placeholder"
            ],
            "decisionIds": [
              "sample"
            ],
            "notJudged": "sample",
            "evidenceDigest": "sample",
            "reviewedFiles": [
              {
                "path": "sample",
                "sha256": "sample"
              }
            ]
          }
        ],
        "fixRounds": 0,
        "escalations": [
          {
            "id": "sample",
            "at": 0,
            "scope": "plan",
            "targetId": "sample",
            "reason": "plan-unresolved",
            "question": "sample",
            "unmetCriterionIds": [
              "sample"
            ],
            "decisionIds": [
              "sample"
            ],
            "failurePause": true,
            "recheckPending": {
              "summary": "sample"
            },
            "resolvedAt": 0,
            "reply": {
              "text": "sample",
              "reading": "approve",
              "outcome": "act",
              "decisionId": "sample"
            }
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "at": 0,
            "action": "created",
            "targetId": "sample",
            "reason": "sample",
            "decisionIds": [
              "sample"
            ],
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "record": {
              "kind": "fix-scheduled"
            }
          }
        ],
        "usage": {
          "inputTokens": 0,
          "outputTokens": 0,
          "cacheReadTokens": 0,
          "cacheWriteTokens": 0,
          "reasoningTokens": 0,
          "llmCallCount": 0,
          "turnCount": 0,
          "toolCallCount": 0,
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample"
        },
        "judgmentUsage": {
          "calls": 0,
          "inputTokens": 0,
          "outputTokens": 0
        },
        "plannerAgentIds": [
          "sample"
        ],
        "agentUsage": {},
        "answer": "sample",
        "statusLine": "sample",
        "planningPhase": "sample",
        "commit": {
          "status": "committed",
          "hash": "sample",
          "note": "sample"
        },
        "budgetSetByOwner": false,
        "heldChange": {
          "at": 0,
          "step": "sample",
          "said": "sample"
        },
        "failureKind": "transport",
        "error": "sample",
        "createdAt": 0,
        "completedAt": 0,
        "statusChangedAt": 0
      },
      "ownerAgentId": "sample",
      "replayed": false
    }
  },
  "contracts.status": {
    "methodId": "contracts.status",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "sessionId": "sample",
      "ownerAgentId": "sample",
      "origin": "turn",
      "ask": "sample",
      "goal": "sample",
      "status": "queued",
      "statusLine": "sample",
      "failureKind": "transport",
      "error": "sample",
      "groupCount": 0,
      "unitCount": 0,
      "unitsPassed": 0,
      "unitsFailed": 0,
      "openEscalationIds": [
        "sample"
      ],
      "openEscalation": {
        "id": "sample",
        "at": 0,
        "question": "sample"
      },
      "usage": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "llmCallCount": 0,
        "turnCount": 0,
        "toolCallCount": 0,
        "costUsd": 0,
        "costState": "priced",
        "costSource": "user",
        "pricingAsOf": "sample"
      },
      "createdAt": 0,
      "completedAt": 0,
      "updatedAt": 0,
      "held": {
        "code": "input-unavailable",
        "reason": "sample",
        "at": 0
      },
      "revision": "sample"
    }
  },
  "contracts.summaries": {
    "methodId": "contracts.summaries",
    "http": null,
    "status": 200,
    "body": {
      "contracts": [
        {
          "id": "sample",
          "sessionId": "sample",
          "ownerAgentId": "sample",
          "origin": "turn",
          "ask": "sample",
          "goal": "sample",
          "status": "queued",
          "statusLine": "sample",
          "failureKind": "transport",
          "error": "sample",
          "groupCount": 0,
          "unitCount": 0,
          "unitsPassed": 0,
          "unitsFailed": 0,
          "openEscalationIds": [
            "sample"
          ],
          "openEscalation": {
            "id": "sample",
            "at": 0,
            "question": "sample"
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "createdAt": 0,
          "completedAt": 0,
          "updatedAt": 0,
          "held": {
            "code": "input-unavailable",
            "reason": "sample",
            "at": 0
          },
          "revision": "sample"
        }
      ]
    }
  },
  "control.auth.current": {
    "methodId": "control.auth.current",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/auth"
    },
    "status": 200,
    "body": {
      "authenticated": false,
      "authMode": "anonymous",
      "tokenPresent": false,
      "authorizationHeaderPresent": false,
      "sessionCookiePresent": false,
      "principalId": "sample",
      "principalKind": "user",
      "credential": "local",
      "admin": false,
      "scopes": [
        "sample"
      ],
      "roles": [
        "sample"
      ],
      "expiresAt": 0,
      "ownerHimself": false
    }
  },
  "control.auth.login": {
    "methodId": "control.auth.login",
    "http": {
      "method": "POST",
      "path": "/login"
    },
    "status": 200,
    "body": {
      "authenticated": false,
      "token": "sample",
      "username": "sample",
      "expiresAt": 0
    }
  },
  "control.auth.logout": {
    "methodId": "control.auth.logout",
    "http": {
      "method": "POST",
      "path": "/logout"
    },
    "status": 200,
    "body": {
      "revoked": false
    }
  },
  "control.clients.list": {
    "methodId": "control.clients.list",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/clients"
    },
    "status": 200,
    "body": {
      "clients": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "connectedAt": 0,
          "lastSeenAt": 0,
          "userId": "sample"
        }
      ]
    }
  },
  "control.contract": {
    "methodId": "control.contract",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/contract"
    },
    "status": 200,
    "body": {
      "contract": {
        "version": 0,
        "product": {
          "id": "sample",
          "surface": "sample",
          "version": "sample"
        },
        "auth": {
          "modes": [
            "sample"
          ],
          "login": {
            "method": "sample",
            "path": "sample",
            "requestSchema": {
              "username": "sample",
              "password": "sample",
              "newPassword": "sample"
            },
            "responseSchema": {
              "authenticated": false,
              "token": "sample",
              "username": "sample",
              "expiresAt": 0
            }
          },
          "current": {
            "method": "sample",
            "path": "sample",
            "aliasPaths": [
              "sample"
            ],
            "responseSchema": {
              "authenticated": false,
              "authMode": "anonymous",
              "tokenPresent": false,
              "authorizationHeaderPresent": false,
              "sessionCookiePresent": false,
              "principalId": "sample",
              "principalKind": "user",
              "credential": "local",
              "admin": false,
              "scopes": [
                "sample"
              ],
              "roles": [
                "sample"
              ],
              "expiresAt": 0,
              "ownerHimself": false
            }
          },
          "sessionCookie": {
            "name": "sample",
            "httpOnly": false,
            "sameSite": "sample",
            "path": "sample"
          },
          "bearer": {
            "header": "sample",
            "queryParameters": [
              "sample"
            ]
          }
        },
        "transports": {
          "http": {
            "statusPath": "sample",
            "methodsPath": "sample",
            "eventsCatalogPath": "sample"
          },
          "sse": {
            "path": "sample",
            "query": {
              "domains": "sample"
            }
          },
          "websocket": {
            "path": "sample",
            "clientFrames": [
              {
                "type": "sample",
                "fields": [
                  "sample"
                ]
              }
            ],
            "serverFrames": [
              {
                "type": "sample",
                "fields": [
                  "sample"
                ]
              }
            ]
          }
        },
        "operator": {
          "methods": [
            {
              "id": "sample",
              "title": "sample",
              "description": "sample",
              "category": "sample",
              "source": "sample",
              "access": "sample",
              "transport": [
                "sample"
              ],
              "scopes": [
                "sample"
              ],
              "http": {
                "method": "sample",
                "path": "sample"
              },
              "events": [
                "sample"
              ],
              "inputSchema": {},
              "outputSchema": {},
              "pluginId": "sample",
              "dangerous": false,
              "effects": [
                "sample"
              ],
              "effect": "read",
              "ownerOnly": false,
              "modelRefused": false,
              "confirmation": "confirm",
              "irreversible": false,
              "changesContract": false,
              "recipients": [
                "sample"
              ],
              "invokable": false,
              "workFolders": [
                "sample"
              ],
              "notWorkFolders": {},
              "daemonFiles": [
                "sample"
              ],
              "notDaemonFiles": {},
              "risk": "none",
              "replay": {
                "in": "sample",
                "name": "sample",
                "behavior": "sample"
              },
              "repeat": "safe",
              "errorCodes": [
                {
                  "code": "sample",
                  "status": 0,
                  "meaning": "sample"
                }
              ],
              "metadata": {}
            }
          ],
          "events": [
            {
              "id": "sample",
              "title": "sample",
              "description": "sample",
              "category": "sample",
              "source": "sample",
              "transport": [
                "sample"
              ],
              "scopes": [
                "sample"
              ],
              "domains": [
                "sample"
              ],
              "wireEvents": [
                "sample"
              ],
              "outputSchema": {},
              "pluginId": "sample",
              "metadata": {}
            }
          ],
          "schemaCoverage": {
            "methods": 0,
            "typedInputs": 0,
            "genericInputs": 0,
            "typedOutputs": 0,
            "genericOutputs": 0
          },
          "eventCoverage": {
            "events": 0,
            "withDomains": 0,
            "withWireEvents": 0
          },
          "validationCoverage": {
            "methods": 0,
            "validated": 0,
            "skippedGeneric": 0,
            "skippedUntyped": 0
          }
        },
        "peer": {
          "contractPath": "sample",
          "relationship": "sample"
        }
      }
    }
  },
  "control.events.catalog": {
    "methodId": "control.events.catalog",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/events/catalog"
    },
    "status": 200,
    "body": {
      "events": [
        {
          "id": "sample",
          "title": "sample",
          "description": "sample",
          "category": "sample",
          "source": "sample",
          "transport": [
            "sample"
          ],
          "scopes": [
            "sample"
          ],
          "domains": [
            "sample"
          ],
          "wireEvents": [
            "sample"
          ],
          "outputSchema": {},
          "pluginId": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "control.events.stream": {
    "methodId": "control.events.stream",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/events"
    },
    "status": 200,
    "body": {
      "contentType": "sample",
      "mode": "sample"
    }
  },
  "control.messages.list": {
    "methodId": "control.messages.list",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/messages"
    },
    "status": 200,
    "body": {
      "messages": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "title": "sample",
          "body": "sample",
          "level": "info",
          "routeId": "sample",
          "surfaceId": "sample",
          "clientId": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "contentPath": "sample",
              "contentUrl": "sample",
              "dataBase64": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "control.methods.get": {
    "methodId": "control.methods.get",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/methods/{methodId}"
    },
    "status": 200,
    "body": {
      "method": {
        "id": "sample",
        "title": "sample",
        "description": "sample",
        "category": "sample",
        "source": "sample",
        "access": "sample",
        "transport": [
          "sample"
        ],
        "scopes": [
          "sample"
        ],
        "http": {
          "method": "sample",
          "path": "sample"
        },
        "events": [
          "sample"
        ],
        "inputSchema": {},
        "outputSchema": {},
        "pluginId": "sample",
        "dangerous": false,
        "effects": [
          "sample"
        ],
        "effect": "read",
        "ownerOnly": false,
        "modelRefused": false,
        "confirmation": "confirm",
        "irreversible": false,
        "changesContract": false,
        "recipients": [
          "sample"
        ],
        "invokable": false,
        "workFolders": [
          "sample"
        ],
        "notWorkFolders": {},
        "daemonFiles": [
          "sample"
        ],
        "notDaemonFiles": {},
        "risk": "none",
        "replay": {
          "in": "sample",
          "name": "sample",
          "behavior": "sample"
        },
        "repeat": "safe",
        "errorCodes": [
          {
            "code": "sample",
            "status": 0,
            "meaning": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "control.methods.list": {
    "methodId": "control.methods.list",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/methods"
    },
    "status": 200,
    "body": {
      "methods": [
        {
          "id": "sample",
          "title": "sample",
          "description": "sample",
          "category": "sample",
          "source": "sample",
          "access": "sample",
          "transport": [
            "sample"
          ],
          "scopes": [
            "sample"
          ],
          "http": {
            "method": "sample",
            "path": "sample"
          },
          "events": [
            "sample"
          ],
          "inputSchema": {},
          "outputSchema": {},
          "pluginId": "sample",
          "dangerous": false,
          "effects": [
            "sample"
          ],
          "effect": "read",
          "ownerOnly": false,
          "modelRefused": false,
          "confirmation": "confirm",
          "irreversible": false,
          "changesContract": false,
          "recipients": [
            "sample"
          ],
          "invokable": false,
          "workFolders": [
            "sample"
          ],
          "notWorkFolders": {},
          "daemonFiles": [
            "sample"
          ],
          "notDaemonFiles": {},
          "risk": "none",
          "replay": {
            "in": "sample",
            "name": "sample",
            "behavior": "sample"
          },
          "repeat": "safe",
          "errorCodes": [
            {
              "code": "sample",
              "status": 0,
              "meaning": "sample"
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "control.snapshot": {
    "methodId": "control.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/control-plane"
    },
    "status": 200,
    "body": {
      "server": {
        "enabled": false,
        "host": "sample",
        "port": 0,
        "baseUrl": "sample",
        "streamingMode": "sse",
        "sessionTtlMs": 0
      },
      "totals": {
        "clients": 0,
        "activeClients": 0,
        "surfaceMessages": 0,
        "recentEvents": 0,
        "requests": 0,
        "errors": 0
      },
      "clients": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "connectedAt": 0,
          "lastSeenAt": 0,
          "userId": "sample"
        }
      ],
      "messages": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "title": "sample",
          "body": "sample",
          "level": "info",
          "routeId": "sample",
          "surfaceId": "sample",
          "clientId": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "contentPath": "sample",
              "contentUrl": "sample",
              "dataBase64": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "metadata": {}
        }
      ],
      "recentEvents": [
        {
          "id": "sample",
          "event": "sample",
          "createdAt": 0,
          "payload": "sample"
        }
      ]
    }
  },
  "control.status": {
    "methodId": "control.status",
    "http": {
      "method": "GET",
      "path": "/status"
    },
    "status": 200,
    "body": {
      "status": "sample",
      "version": "sample",
      "buildVersion": "sample",
      "platformVersion": "sample",
      "cluster": "sample",
      "receipts": [
        {
          "id": "sample",
          "text": "sample",
          "at": 0
        }
      ]
    }
  },
  "control.web": {
    "methodId": "control.web",
    "http": {
      "method": "GET",
      "path": "/api/control-plane/web"
    },
    "status": 200,
    "body": {
      "html": "sample"
    }
  },
  "relay.codes.list": {
    "methodId": "relay.codes.list",
    "http": null,
    "status": 200,
    "body": {
      "codes": [
        {
          "id": "sample",
          "name": "sample",
          "createdAt": 0,
          "lastSeenAt": 0
        }
      ]
    }
  },
  "relay.codes.revoke": {
    "methodId": "relay.codes.revoke",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "revoked": false,
      "closedConnections": 0
    }
  },
  "relay.pairing.mint": {
    "methodId": "relay.pairing.mint",
    "http": null,
    "status": 200,
    "body": {
      "pairing": {
        "protocol": 0,
        "relayUrl": "sample",
        "rid": "sample",
        "daemonPublicKey": "sample",
        "code": "sample",
        "label": "sample"
      },
      "status": "disabled",
      "words": "sample",
      "codeId": "sample",
      "codeName": "sample"
    }
  },
  "relay.reachability.get": {
    "methodId": "relay.reachability.get",
    "http": null,
    "status": 200,
    "body": {
      "status": "disabled",
      "configured": false,
      "words": "sample",
      "relayUrl": "sample",
      "rendezvousId": "sample",
      "refusal": {
        "code": "sample",
        "message": "sample",
        "state": "sample",
        "next": [
          "sample"
        ],
        "retryable": false
      }
    }
  },
  "update.check": {
    "methodId": "update.check",
    "http": null,
    "status": 200,
    "body": {
      "armed": false,
      "offReason": "sample",
      "currentVersion": "sample",
      "releasesUrl": "sample",
      "checkIntervalMs": 0,
      "firstCheckDelayMs": 0,
      "failedCheckCount": 0,
      "lastCheckFailure": "sample",
      "pendingVersion": "sample",
      "installing": {
        "version": "sample",
        "since": 0,
        "receivedBytes": 0,
        "file": "sample",
        "fileReceivedBytes": 0,
        "fileTotalBytes": 0,
        "fileNumber": 0,
        "fileCount": 0
      },
      "pendingSince": 0,
      "pendingBlockedBy": [
        "sample"
      ],
      "rejectedVersion": "sample",
      "recoveryRequired": true,
      "transactionRecovery": {
        "operation": "update",
        "phase": "claim",
        "committed": false,
        "recoveryRequired": false,
        "targets": [
          "sample"
        ],
        "recoveryPaths": [
          "sample"
        ],
        "recoveryErrors": [
          "sample"
        ]
      },
      "check": "ran"
    }
  },
  "update.status": {
    "methodId": "update.status",
    "http": null,
    "status": 200,
    "body": {
      "armed": false,
      "offReason": "sample",
      "currentVersion": "sample",
      "releasesUrl": "sample",
      "checkIntervalMs": 0,
      "firstCheckDelayMs": 0,
      "failedCheckCount": 0,
      "lastCheckFailure": "sample",
      "pendingVersion": "sample",
      "installing": {
        "version": "sample",
        "since": 0,
        "receivedBytes": 0,
        "file": "sample",
        "fileReceivedBytes": 0,
        "fileTotalBytes": 0,
        "fileNumber": 0,
        "fileCount": 0
      },
      "pendingSince": 0,
      "pendingBlockedBy": [
        "sample"
      ],
      "rejectedVersion": "sample",
      "recoveryRequired": true,
      "transactionRecovery": {
        "operation": "update",
        "phase": "claim",
        "committed": false,
        "recoveryRequired": false,
        "targets": [
          "sample"
        ],
        "recoveryPaths": [
          "sample"
        ],
        "recoveryErrors": [
          "sample"
        ]
      }
    }
  },
  "cost.attribution.get": {
    "methodId": "cost.attribution.get",
    "http": null,
    "status": 200,
    "body": {
      "window": "24h",
      "windowStartMs": 0,
      "dimension": "agent",
      "totalCostUsd": 0,
      "costState": "priced",
      "costSource": "user",
      "pricingAsOf": "sample",
      "pricedRecordCount": 0,
      "unpricedRecordCount": 0,
      "tokens": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0
      },
      "rows": [
        {
          "key": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "pricedRecordCount": 0,
          "unpricedRecordCount": 0,
          "tokens": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0
          },
          "models": [
            {
              "key": "sample",
              "priced": false
            }
          ]
        }
      ]
    }
  },
  "deliveries.get": {
    "methodId": "deliveries.get",
    "http": {
      "method": "GET",
      "path": "/api/deliveries/{deliveryId}"
    },
    "status": 200,
    "body": {
      "delivery": {
        "id": "sample",
        "runId": "sample",
        "jobId": "sample",
        "target": {
          "kind": "none",
          "surfaceKind": "tui",
          "address": "sample",
          "routeId": "sample",
          "label": "sample"
        },
        "status": "pending",
        "startedAt": 0,
        "endedAt": 0,
        "error": "sample",
        "responseId": "sample"
      }
    }
  },
  "deliveries.list": {
    "methodId": "deliveries.list",
    "http": {
      "method": "GET",
      "path": "/api/deliveries"
    },
    "status": 200,
    "body": {
      "totals": {
        "queued": 0,
        "started": 0,
        "succeeded": 0,
        "failed": 0,
        "deadLettered": 0
      },
      "attempts": [
        {
          "id": "sample",
          "runId": "sample",
          "jobId": "sample",
          "target": {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          },
          "status": "pending",
          "startedAt": 0,
          "endedAt": 0,
          "error": "sample",
          "responseId": "sample"
        }
      ]
    }
  },
  "notifications.deadLetters.list": {
    "methodId": "notifications.deadLetters.list",
    "http": null,
    "status": 200,
    "body": {
      "entries": [
        {
          "id": "sample",
          "channel": "sample",
          "event": "sample",
          "summary": "sample",
          "createdAt": 0,
          "deadAt": 0,
          "attempts": 0,
          "finalError": "sample",
          "failureClass": "retryable",
          "status": 0
        }
      ],
      "total": 0
    }
  },
  "notifications.deadLetters.replay": {
    "methodId": "notifications.deadLetters.replay",
    "http": null,
    "status": 200,
    "body": {
      "results": [
        {
          "id": "sample",
          "outcome": "delivered",
          "reason": "sample",
          "changes": [
            {
              "field": "sample",
              "was": "sample",
              "now": "sample"
            }
          ]
        }
      ],
      "delivered": 0,
      "retrying": 0,
      "failed": 0,
      "notFound": 0,
      "destinationChanged": 0
    }
  },
  "notifications.send": {
    "methodId": "notifications.send",
    "http": null,
    "status": 200,
    "body": {
      "attempted": 0,
      "delivered": 0,
      "failed": 0,
      "textSent": false,
      "results": [
        {
          "ok": false,
          "error": "sample",
          "status": 0,
          "outcome": "sample"
        }
      ],
      "chat": {
        "attempted": 0,
        "failed": 0
      }
    }
  },
  "email.attachment.get": {
    "methodId": "email.attachment.get",
    "http": null,
    "status": 200,
    "body": {
      "filename": "sample",
      "contentType": "sample",
      "sizeBytes": 0,
      "contentBase64": "sample"
    }
  },
  "email.draft.create": {
    "methodId": "email.draft.create",
    "http": {
      "method": "POST",
      "path": "/api/email/drafts"
    },
    "status": 200,
    "body": {
      "draftId": "sample",
      "uid": 0,
      "uidValidity": 0,
      "mailbox": "sample"
    }
  },
  "email.draft.update": {
    "methodId": "email.draft.update",
    "http": null,
    "status": 200,
    "body": {
      "draftId": "sample",
      "uid": 0,
      "uidValidity": 0,
      "mailbox": "sample",
      "replaced": 0
    }
  },
  "email.drafts.list": {
    "methodId": "email.drafts.list",
    "http": null,
    "status": 200,
    "body": {
      "drafts": [
        {
          "uid": 0,
          "to": "sample",
          "subject": "sample",
          "date": "sample",
          "inReplyTo": "sample",
          "body": "sample"
        }
      ],
      "total": 0,
      "mailbox": "sample",
      "uidValidity": 0
    }
  },
  "email.expectation.cancel": {
    "methodId": "email.expectation.cancel",
    "http": null,
    "status": 200,
    "body": {
      "cancelled": false,
      "expectation": {
        "id": "sample",
        "kind": "sample",
        "serviceDomain": "sample",
        "recipientAddress": "sample",
        "purpose": "sample",
        "openedAt": "sample",
        "expiresAt": "sample",
        "authority": "sample",
        "remainingMs": 0
      }
    }
  },
  "email.expectation.list": {
    "methodId": "email.expectation.list",
    "http": null,
    "status": 200,
    "body": {
      "expectations": [
        {
          "id": "sample",
          "kind": "sample",
          "serviceDomain": "sample",
          "recipientAddress": "sample",
          "purpose": "sample",
          "openedAt": "sample",
          "expiresAt": "sample",
          "authority": "sample",
          "remainingMs": 0
        }
      ],
      "total": 0
    }
  },
  "email.expectation.open": {
    "methodId": "email.expectation.open",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "serviceDomain": "sample",
      "recipientAddress": "sample",
      "purpose": "sample",
      "openedAt": "sample",
      "expiresAt": "sample",
      "authority": "sample",
      "remainingMs": 0,
      "watching": {
        "running": false,
        "reason": "sample"
      }
    }
  },
  "email.expectation.wait": {
    "methodId": "email.expectation.wait",
    "http": null,
    "status": 200,
    "body": {
      "state": "waiting",
      "id": "sample",
      "replacedBy": "sample",
      "expectation": {
        "id": "sample",
        "kind": "sample",
        "serviceDomain": "sample",
        "recipientAddress": "sample",
        "purpose": "sample",
        "openedAt": "sample",
        "expiresAt": "sample",
        "authority": "sample",
        "remainingMs": 0
      },
      "arrivals": [
        {
          "messageId": "sample",
          "at": "sample",
          "reason": "sample"
        }
      ],
      "messageId": "sample",
      "at": "sample",
      "token": {
        "kind": "link",
        "url": "sample",
        "linkHost": "sample",
        "code": "sample"
      },
      "detail": "sample",
      "watching": {
        "running": false,
        "reason": "sample"
      }
    }
  },
  "email.inbound.status": {
    "methodId": "email.inbound.status",
    "http": null,
    "status": 200,
    "body": {
      "enabled": false,
      "running": false,
      "mode": "sample",
      "reason": "sample",
      "account": "sample",
      "mailbox": "sample",
      "source": {
        "kind": "sample",
        "basis": "sample",
        "detail": "sample",
        "latency": "sample"
      },
      "capability": {
        "state": "sample",
        "reason": "sample",
        "detail": "sample",
        "fix": "sample"
      },
      "cursors": [
        {
          "account": "sample",
          "mailbox": "sample",
          "source": "sample",
          "position": "sample",
          "updatedAt": "sample",
          "ageMs": 0
        }
      ],
      "expectations": [
        {
          "id": "sample",
          "serviceDomain": "sample",
          "recipientAddress": "sample",
          "purpose": "sample",
          "openedAt": "sample",
          "expiresAt": "sample",
          "remainingMs": 0
        }
      ],
      "retention": {
        "cursors": {
          "kept": 0,
          "maxCursors": 0
        },
        "records": {
          "kept": 0,
          "stored": 0,
          "retentionDays": 0,
          "maxRecords": 0,
          "maxBodyExcerptChars": 0,
          "reapedOnWrite": 0
        },
        "expectations": {
          "open": 0,
          "maxOpen": 0
        },
        "lastSweep": {
          "sweptAt": 0,
          "trigger": "sample",
          "summary": "sample",
          "failures": [
            "sample"
          ]
        }
      },
      "stores": [
        {
          "store": "sample",
          "state": "sample",
          "detail": "sample"
        }
      ],
      "noticeDelivery": {
        "state": "sample",
        "reason": "sample",
        "detail": "sample",
        "fix": "sample",
        "since": "sample",
        "unannounced": 0
      },
      "health": {
        "kind": "sample",
        "id": "sample",
        "label": "sample",
        "state": "sample",
        "enabled": false,
        "account": "sample",
        "mailbox": "sample",
        "mode": "sample",
        "reason": "sample"
      }
    }
  },
  "email.inbox.list": {
    "methodId": "email.inbox.list",
    "http": {
      "method": "GET",
      "path": "/api/email/inbox"
    },
    "status": 200,
    "body": {
      "messages": [
        {
          "uid": 0,
          "from": "sample",
          "subject": "sample",
          "date": "sample",
          "unread": false,
          "bodyPreview": "sample",
          "messageId": "sample",
          "triageLabel": "spam",
          "screening": "screened",
          "screeningReason": "sample"
        }
      ],
      "total": 0,
      "unreadable": [
        {
          "uid": 0,
          "detail": "sample"
        }
      ],
      "uidValidity": 0
    }
  },
  "email.inbox.read": {
    "methodId": "email.inbox.read",
    "http": {
      "method": "GET",
      "path": "/api/email/inbox/{uid}"
    },
    "status": 200,
    "body": {
      "uid": 0,
      "from": "sample",
      "subject": "sample",
      "date": "sample",
      "messageId": "sample",
      "bodyText": "sample",
      "bodyHtml": "sample",
      "attachments": [
        {
          "filename": "sample",
          "contentType": "sample",
          "sizeBytes": 0
        }
      ],
      "uidValidity": 0,
      "bodyUnavailable": [
        {
          "section": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "email.inbox.update": {
    "methodId": "email.inbox.update",
    "http": null,
    "status": 200,
    "body": {
      "uid": 0,
      "action": "sample",
      "movedTo": "sample"
    }
  },
  "email.send": {
    "methodId": "email.send",
    "http": {
      "method": "POST",
      "path": "/api/email/send"
    },
    "status": 200,
    "body": {
      "messageId": "sample",
      "sentAt": "sample",
      "repeated": false
    }
  },
  "flags.graduation.report": {
    "methodId": "flags.graduation.report",
    "http": null,
    "status": 200,
    "body": {
      "generatedAt": 0,
      "entries": [
        {
          "flagId": "sample",
          "name": "sample",
          "tier": 0,
          "currentDefault": "enabled",
          "runtimeToggleable": false,
          "state": "dark",
          "evidence": {
            "instrumentation": "divergence-simulation",
            "divergence": {
              "divergenceRate": 0,
              "totalEvaluations": 0,
              "gateStatus": "allowed"
            },
            "note": "sample"
          },
          "blocker": {
            "reason": "sample",
            "date": "sample"
          },
          "note": "sample"
        }
      ],
      "summary": {
        "total": 0,
        "dark": 0,
        "soaking": 0,
        "graduateCandidate": 0,
        "graduated": 0,
        "blocked": 0
      },
      "releaseBlockers": [
        "sample"
      ]
    }
  },
  "flags.status": {
    "methodId": "flags.status",
    "http": null,
    "status": 200,
    "body": {
      "pendingRestart": [
        {
          "featureId": "sample",
          "running": "enabled",
          "saved": "enabled"
        }
      ]
    }
  },
  "fleet.archive": {
    "methodId": "fleet.archive",
    "http": null,
    "status": 200,
    "body": {
      "archived": false,
      "count": 0,
      "reason": "sample"
    }
  },
  "fleet.archived.list": {
    "methodId": "fleet.archived.list",
    "http": null,
    "status": 200,
    "body": {
      "capturedAt": 0,
      "nodes": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ]
    }
  },
  "fleet.archiveFinished": {
    "methodId": "fleet.archiveFinished",
    "http": null,
    "status": 200,
    "body": {
      "archivedCount": 0
    }
  },
  "fleet.attempts.judge": {
    "methodId": "fleet.attempts.judge",
    "http": null,
    "status": 200,
    "body": {
      "proposedWinnerItemId": "sample",
      "reasons": [
        "sample"
      ],
      "model": "sample",
      "scoredBy": "model"
    }
  },
  "fleet.attempts.list": {
    "methodId": "fleet.attempts.list",
    "http": null,
    "status": 200,
    "body": {
      "groups": [
        {
          "groupId": "sample",
          "workstreamId": "sample",
          "sourceTitle": "sample",
          "ready": false,
          "candidates": [
            {
              "itemId": "sample",
              "attemptIndex": 0,
              "state": "held-merge",
              "title": "sample",
              "worktreePath": "sample",
              "branch": "sample",
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "failureReason": "sample",
              "diff": {
                "files": [
                  "sample"
                ],
                "unifiedDiff": "sample",
                "stat": "sample"
              }
            }
          ],
          "attemptCount": 0,
          "selectableCandidateCount": 0,
          "unresolved": [
            {
              "itemId": "sample",
              "attemptIndex": 0,
              "title": "sample",
              "state": "sample",
              "reason": "sample"
            }
          ],
          "autoAccept": false,
          "judgment": {
            "proposedWinnerItemId": "sample",
            "reasons": [
              "sample"
            ],
            "model": "sample",
            "scoredBy": "model"
          }
        }
      ]
    }
  },
  "fleet.attempts.pick": {
    "methodId": "fleet.attempts.pick",
    "http": null,
    "status": 200,
    "body": {
      "applied": false,
      "groupId": "sample",
      "winnerItemId": "sample",
      "loserItemIds": [
        "sample"
      ],
      "losers": [
        {
          "id": "sample",
          "outcome": {
            "state": "done",
            "observed": {
              "how": "sample",
              "at": 0
            },
            "check": "sample",
            "since": 0,
            "refusal": {
              "code": "sample",
              "state": "sample",
              "reason": "sample",
              "next": [
                "sample"
              ],
              "retryable": false
            }
          }
        }
      ],
      "auto": false,
      "requiresConfirm": false,
      "group": {
        "groupId": "sample",
        "workstreamId": "sample",
        "sourceTitle": "sample",
        "ready": false,
        "candidates": [
          {
            "itemId": "sample",
            "attemptIndex": 0,
            "state": "held-merge",
            "title": "sample",
            "worktreePath": "sample",
            "branch": "sample",
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "failureReason": "sample",
            "diff": {
              "files": [
                "sample"
              ],
              "unifiedDiff": "sample",
              "stat": "sample"
            }
          }
        ],
        "attemptCount": 0,
        "selectableCandidateCount": 0,
        "unresolved": [
          {
            "itemId": "sample",
            "attemptIndex": 0,
            "title": "sample",
            "state": "sample",
            "reason": "sample"
          }
        ],
        "autoAccept": false,
        "judgment": {
          "proposedWinnerItemId": "sample",
          "reasons": [
            "sample"
          ],
          "model": "sample",
          "scoredBy": "model"
        }
      }
    }
  },
  "fleet.clean": {
    "methodId": "fleet.clean",
    "http": null,
    "status": 200,
    "body": {
      "dryRun": false,
      "daemonHost": "sample",
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      },
      "inspected": 0,
      "matched": [
        {
          "id": "sample",
          "kind": "agent",
          "label": "sample",
          "state": "thinking",
          "reason": "orphaned",
          "detail": "sample",
          "projectRoot": "sample",
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "stopped": false
        }
      ],
      "stopped": 0,
      "affected": [
        "sample"
      ],
      "skipped": 0
    }
  },
  "fleet.conflicts.list": {
    "methodId": "fleet.conflicts.list",
    "http": null,
    "status": 200,
    "body": {
      "conflicts": [
        {
          "workstreamId": "sample",
          "itemId": "sample",
          "title": "sample",
          "worktreePath": "sample",
          "branch": "sample",
          "files": [
            "sample"
          ],
          "resolutionSessionId": "sample"
        }
      ]
    }
  },
  "fleet.conflicts.resolve": {
    "methodId": "fleet.conflicts.resolve",
    "http": null,
    "status": 200,
    "body": {
      "itemId": "sample",
      "sessionId": "sample",
      "worktreePath": "sample",
      "files": [
        "sample"
      ]
    }
  },
  "fleet.conflicts.retry": {
    "methodId": "fleet.conflicts.retry",
    "http": null,
    "status": 200,
    "body": {
      "itemId": "sample",
      "outcome": "merged"
    }
  },
  "fleet.graph.get": {
    "methodId": "fleet.graph.get",
    "http": {
      "method": "GET",
      "path": "/api/fleet/workstreams/{workstreamId}/graph"
    },
    "status": 200,
    "body": {
      "workstreamId": "sample",
      "title": "sample",
      "nodes": [
        {
          "id": "sample",
          "title": "sample",
          "state": "sample",
          "cluster": "sample",
          "files": [
            "sample"
          ],
          "mergeState": "sample",
          "blockedReason": "sample",
          "orphaned": false,
          "remainingDepth": 0,
          "stalled": false,
          "agentId": "sample"
        }
      ],
      "edges": [
        {
          "from": "sample",
          "to": "sample"
        }
      ],
      "pool": {
        "ready": 0,
        "running": 0,
        "atCap": false,
        "capKey": "sample",
        "maxSize": 0,
        "refusal": "sample"
      }
    }
  },
  "fleet.interrupt": {
    "methodId": "fleet.interrupt",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.list": {
    "methodId": "fleet.list",
    "http": null,
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ],
      "nextCursor": "sample",
      "hasMore": false,
      "capturedAt": 0,
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      }
    }
  },
  "fleet.observed.steer": {
    "methodId": "fleet.observed.steer",
    "http": null,
    "status": 200,
    "body": {
      "queued": false,
      "submitted": false,
      "declined": false,
      "messageId": "sample",
      "reason": "sample",
      "sent": [
        "text"
      ],
      "failed": "text"
    }
  },
  "fleet.resume": {
    "methodId": "fleet.resume",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.snapshot": {
    "methodId": "fleet.snapshot",
    "http": null,
    "status": 200,
    "body": {
      "capturedAt": 0,
      "nodes": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ],
      "truncated": false,
      "totalCount": 0,
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      }
    }
  },
  "fleet.steer": {
    "methodId": "fleet.steer",
    "http": null,
    "status": 200,
    "body": {
      "queued": false,
      "messageId": "sample",
      "woke": false,
      "reason": "sample"
    }
  },
  "fleet.stop": {
    "methodId": "fleet.stop",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.unarchive": {
    "methodId": "fleet.unarchive",
    "http": null,
    "status": 200,
    "body": {
      "restored": 0
    }
  },
  "health.snapshot": {
    "methodId": "health.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/health"
    },
    "status": 200,
    "body": {
      "overall": "healthy",
      "degradedDomains": [
        "sample"
      ],
      "providerProblems": [
        "sample"
      ],
      "mcpProblems": {
        "degraded": [
          "sample"
        ],
        "quarantined": [
          "sample"
        ]
      },
      "integrationProblems": [
        "sample"
      ],
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "ops.doctor": {
    "methodId": "ops.doctor",
    "http": null,
    "status": 200,
    "body": {
      "symptom": "sample",
      "playbooks": [
        {
          "id": "sample",
          "name": "sample",
          "checks": [
            {
              "id": "sample",
              "label": "sample",
              "outcome": "pass",
              "severity": "info",
              "summary": "sample"
            }
          ],
          "steps": [
            {
              "step": 0,
              "title": "sample",
              "action": "sample",
              "kind": "command",
              "command": "sample",
              "expectedOutcome": "sample",
              "automatable": false
            }
          ]
        }
      ],
      "available": [
        {
          "id": "sample",
          "name": "sample"
        }
      ]
    }
  },
  "ops.memory.get": {
    "methodId": "ops.memory.get",
    "http": {
      "method": "GET",
      "path": "/api/ops/memory"
    },
    "status": 200,
    "body": {
      "tier": "normal",
      "budgetMb": 0,
      "rssMb": 0,
      "heapUsedMb": 0,
      "heapTotalMb": 0,
      "usedPct": 0,
      "refusingExpensiveWork": false,
      "caches": [
        {
          "id": "sample",
          "name": "sample",
          "entries": 0,
          "estimatedBytes": 0
        }
      ],
      "pausedJobs": [
        "sample"
      ],
      "tripwire": {
        "armed": false,
        "sustainedSec": 0,
        "rateMbPerSec": 0,
        "thresholdMbPerSec": 0
      },
      "thresholds": {
        "elevatedPct": 0,
        "highPct": 0,
        "criticalPct": 0
      },
      "hardLimit": {
        "pct": 0,
        "mb": 0,
        "ceilingMb": 0
      },
      "configFallback": {
        "settings": [
          "sample"
        ],
        "reason": "sample"
      }
    }
  },
  "power.keepAwake.set": {
    "methodId": "power.keepAwake.set",
    "http": {
      "method": "POST",
      "path": "/api/power/keep-awake"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "work": {
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "reasons": [
          "sample"
        ],
        "heldSince": 0,
        "capMinutes": 0,
        "capExpiresAt": 0,
        "capExpired": false
      },
      "keepAwake": {
        "enabled": false,
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "note": "sample",
        "state": "off"
      },
      "sleepEdge": {
        "watching": false,
        "note": "sample"
      }
    }
  },
  "power.status.get": {
    "methodId": "power.status.get",
    "http": {
      "method": "GET",
      "path": "/api/power/status"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "work": {
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "reasons": [
          "sample"
        ],
        "heldSince": 0,
        "capMinutes": 0,
        "capExpiresAt": 0,
        "capExpired": false
      },
      "keepAwake": {
        "enabled": false,
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "note": "sample",
        "state": "off"
      },
      "sleepEdge": {
        "watching": false,
        "note": "sample"
      }
    }
  },
  "runtime.state.get": {
    "methodId": "runtime.state.get",
    "http": {
      "method": "GET",
      "path": "/api/runtime/state"
    },
    "status": 200,
    "body": {
      "capturedAt": 0,
      "domains": {},
      "available": [
        "sample"
      ],
      "unknown": [
        "sample"
      ],
      "truncated": false
    }
  },
  "voice.local.install": {
    "methodId": "voice.local.install",
    "http": {
      "method": "POST",
      "path": "/api/voice/local/install"
    },
    "status": 200,
    "body": {
      "state": "running",
      "startedAt": 0,
      "joined": false
    }
  },
  "voice.local.status": {
    "methodId": "voice.local.status",
    "http": {
      "method": "GET",
      "path": "/api/voice/local/status"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "state": "not-provisioned",
      "tts": {
        "engine": "sample",
        "binaryPresent": false,
        "voicePresent": false,
        "binaryPath": "sample",
        "modelPath": "sample"
      },
      "stt": {
        "engine": "sample",
        "supported": false,
        "state": "not-provisioned",
        "binaryPresent": false,
        "modelPresent": false,
        "binaryPath": "sample",
        "modelPath": "sample",
        "reason": "sample"
      },
      "offerBytes": 0,
      "installInProgress": {
        "startedAt": 0,
        "components": [
          {
            "component": "sample",
            "phase": "skip",
            "message": "sample",
            "bytesTotal": 0,
            "bytesDone": 0
          }
        ]
      },
      "lastInstall": {
        "startedAt": 0,
        "finishedAt": 0,
        "receipt": {
          "proof": {
            "proved": false,
            "stage": "synthesize",
            "phrase": "sample",
            "transcript": "sample",
            "wordOverlap": 0,
            "comparison": "yes",
            "proofBasis": "native-word-sequence",
            "error": "sample",
            "summary": "sample"
          },
          "notes": [
            "sample"
          ],
          "provisioned": false,
          "platform": "sample",
          "tts": {
            "engine": "sample",
            "state": "provisioned",
            "binaryPath": "sample",
            "modelPath": "sample",
            "reason": "sample"
          },
          "stt": {
            "engine": "sample",
            "state": "provisioned",
            "binaryPath": "sample",
            "modelPath": "sample",
            "reason": "sample"
          },
          "components": [
            {
              "id": "sample",
              "state": "installed",
              "bytes": 0,
              "error": "sample"
            }
          ],
          "configured": {
            "set": [
              {
                "key": "sample",
                "value": "sample"
              }
            ],
            "skipped": [
              {
                "key": "sample",
                "reason": "sample"
              }
            ],
            "superseded": [
              {
                "key": "sample",
                "previousValue": "sample",
                "value": "sample"
              }
            ]
          }
        },
        "error": "sample"
      }
    }
  },
  "voice.setup": {
    "methodId": "voice.setup",
    "http": {
      "method": "POST",
      "path": "/api/voice/setup"
    },
    "status": 200,
    "body": {
      "plan": {
        "intent": "sample",
        "shapes": [
          "guided-walkthrough"
        ],
        "steps": [
          {
            "kind": "do",
            "subject": "sample",
            "message": "sample",
            "options": [
              {
                "id": "sample",
                "label": "sample",
                "trade": "sample"
              }
            ]
          }
        ]
      },
      "rendered": "sample",
      "complete": false,
      "installStarted": {
        "state": "running",
        "startedAt": 0,
        "joined": false
      }
    }
  },
  "voice.wake.model.get": {
    "methodId": "voice.wake.model.get",
    "http": {
      "method": "GET",
      "path": "/api/voice/wake/model"
    },
    "status": 200,
    "body": {
      "component": "classifier",
      "offset": 0,
      "bytes": 0,
      "totalBytes": 0,
      "sha256": "sample",
      "dataBase64": "sample",
      "complete": false
    }
  },
  "voice.wake.provision": {
    "methodId": "voice.wake.provision",
    "http": {
      "method": "POST",
      "path": "/api/voice/wake/provision"
    },
    "status": 200,
    "body": {
      "ready": false,
      "mobileFormatReady": false,
      "vadReady": false,
      "modelVersion": "sample",
      "noticePath": "sample",
      "embeddingNoticePath": "sample",
      "recallIsSyntheticOnly": false,
      "outcomes": [
        {
          "component": "classifier",
          "state": "installed",
          "path": "sample",
          "bytes": 0,
          "error": "sample"
        }
      ]
    }
  },
  "voice.wake.status": {
    "methodId": "voice.wake.status",
    "http": {
      "method": "GET",
      "path": "/api/voice/wake/status"
    },
    "status": 200,
    "body": {
      "ready": false,
      "reason": "sample",
      "classifier": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "mobileClassifier": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "notice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "embedding": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "embeddingNotice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vad": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vadNotice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vadReady": false,
      "downloadBytes": 0,
      "modelVersion": "sample",
      "recallIsSyntheticOnly": false
    }
  },
  "hooks.trace.post": {
    "methodId": "hooks.trace.post",
    "http": null,
    "status": 200,
    "body": {
      "recorded": 0,
      "refused": 0,
      "detail": {}
    }
  },
  "inbound.telegram.cancel": {
    "methodId": "inbound.telegram.cancel",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/cancel"
    },
    "status": 200,
    "body": {
      "outcome": "cancelled",
      "execution": "not-started"
    }
  },
  "inbound.telegram.configure": {
    "methodId": "inbound.telegram.configure",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/configure"
    },
    "status": 200,
    "body": {
      "outcome": "configured",
      "configurationId": "sample",
      "accountIdentity": {
        "id": "sample",
        "username": "sample",
        "revision": "sample"
      },
      "expiresAt": 0,
      "pendingRetentionMs": 0,
      "processing": "requires-per-message-approval",
      "restart": "selected-route-held-without-original-or-grant"
    }
  },
  "inbound.telegram.decide": {
    "methodId": "inbound.telegram.decide",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/decide"
    },
    "status": 200,
    "body": {
      "outcome": "transferred",
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      },
      "execution": "not-started"
    }
  },
  "inbound.telegram.list": {
    "methodId": "inbound.telegram.list",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/list"
    },
    "status": 200,
    "body": {
      "outcome": "listed",
      "records": [
        {
          "id": "sample",
          "ref": {
            "sessionId": "sample",
            "inputId": "sample",
            "sourceId": "sample",
            "sourceRevision": "sample",
            "requestId": "sample"
          },
          "origin": {
            "kind": "external-original",
            "accountId": "sample",
            "accountRevision": "sample",
            "routeId": "sample",
            "routeRevision": "sample"
          },
          "configurationId": "sample",
          "ownerRevision": "sample",
          "owner": {
            "kind": "pairing-token",
            "principalId": "sample",
            "tokenId": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopes": [
              "sample"
            ]
          },
          "workspaceRevision": "sample",
          "approvalId": "sample",
          "choices": {
            "processingPurpose": "accept-external-message-for-owner-review",
            "sourceRetention": "memory-only-until-review-close-or-deadline",
            "sourceRetentionMs": 0,
            "derivedRecord": "external-source-reference-only-v1",
            "derivedRecordRetentionMs": 0,
            "execution": "none",
            "ownerMayReadOriginal": true
          },
          "acceptedAt": 0,
          "sourceExpiresAt": 0,
          "recordExpiresAt": 0,
          "state": "accepted-for-review",
          "execution": "not-started"
        }
      ],
      "pending": [
        {
          "ref": {
            "sessionId": "sample",
            "inputId": "sample",
            "sourceId": "sample",
            "sourceRevision": "sample",
            "requestId": "sample"
          },
          "approvalId": "sample",
          "sourceExpiresAt": 0,
          "outcome": "awaiting-owner"
        }
      ],
      "chats": [
        {
          "configurationId": "sample",
          "keepsNewMessages": false
        }
      ]
    }
  },
  "inbound.telegram.read": {
    "methodId": "inbound.telegram.read",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/read"
    },
    "status": 200,
    "body": {
      "outcome": "recorded",
      "record": {
        "id": "sample",
        "ref": {
          "sessionId": "sample",
          "inputId": "sample",
          "sourceId": "sample",
          "sourceRevision": "sample",
          "requestId": "sample"
        },
        "origin": {
          "kind": "external-original",
          "accountId": "sample",
          "accountRevision": "sample",
          "routeId": "sample",
          "routeRevision": "sample"
        },
        "configurationId": "sample",
        "ownerRevision": "sample",
        "owner": {
          "kind": "pairing-token",
          "principalId": "sample",
          "tokenId": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopes": [
            "sample"
          ]
        },
        "workspaceRevision": "sample",
        "approvalId": "sample",
        "choices": {
          "processingPurpose": "accept-external-message-for-owner-review",
          "sourceRetention": "memory-only-until-review-close-or-deadline",
          "sourceRetentionMs": 0,
          "derivedRecord": "external-source-reference-only-v1",
          "derivedRecordRetentionMs": 0,
          "execution": "none",
          "ownerMayReadOriginal": true
        },
        "acceptedAt": 0,
        "sourceExpiresAt": 0,
        "recordExpiresAt": 0,
        "state": "accepted-for-review",
        "execution": "not-started"
      },
      "source": "available-in-memory",
      "recovery": "owner-review-available",
      "original": {
        "text": "sample",
        "unsupportedSources": [
          {
            "kind": "sample",
            "label": "sample"
          }
        ]
      }
    }
  },
  "inbound.telegram.release": {
    "methodId": "inbound.telegram.release",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/release"
    },
    "status": 200,
    "body": {
      "outcome": "released",
      "route": "normal-handling-resumes"
    }
  },
  "inbound.telegram.revoke": {
    "methodId": "inbound.telegram.revoke",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/revoke"
    },
    "status": 200,
    "body": {
      "outcome": "revoked",
      "route": "remains-selected-and-held"
    }
  },
  "inbound.telegram.status": {
    "methodId": "inbound.telegram.status",
    "http": {
      "method": "POST",
      "path": "/api/inbound/telegram/status"
    },
    "status": 200,
    "body": {
      "outcome": "recorded",
      "record": {
        "id": "sample",
        "ref": {
          "sessionId": "sample",
          "inputId": "sample",
          "sourceId": "sample",
          "sourceRevision": "sample",
          "requestId": "sample"
        },
        "origin": {
          "kind": "external-original",
          "accountId": "sample",
          "accountRevision": "sample",
          "routeId": "sample",
          "routeRevision": "sample"
        },
        "configurationId": "sample",
        "ownerRevision": "sample",
        "owner": {
          "kind": "pairing-token",
          "principalId": "sample",
          "tokenId": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopes": [
            "sample"
          ]
        },
        "workspaceRevision": "sample",
        "approvalId": "sample",
        "choices": {
          "processingPurpose": "accept-external-message-for-owner-review",
          "sourceRetention": "memory-only-until-review-close-or-deadline",
          "sourceRetentionMs": 0,
          "derivedRecord": "external-source-reference-only-v1",
          "derivedRecordRetentionMs": 0,
          "execution": "none",
          "ownerMayReadOriginal": true
        },
        "acceptedAt": 0,
        "sourceExpiresAt": 0,
        "recordExpiresAt": 0,
        "state": "accepted-for-review",
        "execution": "not-started"
      },
      "source": "available-in-memory",
      "recovery": "owner-review-available",
      "original": {
        "text": "sample",
        "unsupportedSources": [
          {
            "kind": "sample",
            "label": "sample"
          }
        ]
      }
    }
  },
  "intelligence.snapshot": {
    "methodId": "intelligence.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/intelligence"
    },
    "status": 200,
    "body": {
      "diagnosticsStatus": "sample",
      "symbolSearchStatus": "sample",
      "hoverStatus": "sample",
      "languageServers": [
        {
          "language": "sample",
          "state": "sample"
        }
      ],
      "errorCount": 0,
      "warningCount": 0
    }
  },
  "judgment.battery.run": {
    "methodId": "judgment.battery.run",
    "http": {
      "method": "POST",
      "path": "/api/judgment/batteries/run"
    },
    "status": 200,
    "body": {
      "protocolVersion": 1,
      "requestId": "sample",
      "battery": "webui.models.catalog-provider-match",
      "batteryVersion": 1,
      "status": "settled",
      "value": {
        "matches": [
          false
        ]
      },
      "readings": {},
      "outcome": "act",
      "evidence": [
        {
          "decisionId": "sample",
          "model": "sample",
          "requestedModel": "sample",
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0
          },
          "latencyMs": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.askHomeGraph": {
    "methodId": "homeassistant.homeGraph.askHomeGraph",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/ask"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "query": "sample",
      "answer": {},
      "results": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.browse": {
    "methodId": "homeassistant.homeGraph.browse",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/browse"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.export": {
    "methodId": "homeassistant.homeGraph.export",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/export"
    },
    "status": 200,
    "body": {
      "version": 0,
      "exportedAt": 0,
      "spaceId": "sample",
      "installationId": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "extractions": [
        {
          "id": "sample",
          "sourceId": "sample",
          "artifactId": "sample",
          "extractorId": "sample",
          "format": "sample",
          "title": "sample",
          "summary": "sample",
          "excerpt": "sample",
          "sections": [
            "sample"
          ],
          "links": [
            "sample"
          ],
          "estimatedTokens": 0,
          "structure": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.generateHomeGraphPacket": {
    "methodId": "homeassistant.homeGraph.generateHomeGraphPacket",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/packet"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.generateRoomPage": {
    "methodId": "homeassistant.homeGraph.generateRoomPage",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/room-page"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.import": {
    "methodId": "homeassistant.homeGraph.import",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/import"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "imported": {}
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphArtifact": {
    "methodId": "homeassistant.homeGraph.ingestHomeGraphArtifact",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/ingest/artifact"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphNote": {
    "methodId": "homeassistant.homeGraph.ingestHomeGraphNote",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/ingest/note"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphUrl": {
    "methodId": "homeassistant.homeGraph.ingestHomeGraphUrl",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/ingest/url"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.linkHomeGraphKnowledge": {
    "methodId": "homeassistant.homeGraph.linkHomeGraphKnowledge",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/link"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "edge": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "target": {}
    }
  },
  "homeassistant.homeGraph.listHomeGraphIssues": {
    "methodId": "homeassistant.homeGraph.listHomeGraphIssues",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/issues"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.map": {
    "methodId": "homeassistant.homeGraph.map",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/map"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "generatedAt": 0,
      "width": 0,
      "height": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "totalNodeCount": 0,
      "totalEdgeCount": 0,
      "nextCursor": "sample",
      "facets": {
        "recordKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceTypes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueCodes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueSeverities": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "edgeRelations": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "tags": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "homeAssistant": {}
      },
      "nodes": [
        {
          "id": "sample",
          "recordKind": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "x": 0,
          "y": 0,
          "radius": 0,
          "metadata": {}
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromId": "sample",
          "toId": "sample",
          "source": "sample",
          "target": "sample",
          "fromTitle": "sample",
          "toTitle": "sample",
          "sourceTitle": "sample",
          "targetTitle": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {}
        }
      ],
      "svg": "sample"
    }
  },
  "homeassistant.homeGraph.pages.list": {
    "methodId": "homeassistant.homeGraph.pages.list",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/pages"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "pages": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.refinement.run": {
    "methodId": "homeassistant.homeGraph.refinement.run",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/refinement/run"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "result": {
        "scannedGaps": 0,
        "candidateGaps": 0,
        "processedGaps": 0,
        "createdGaps": 0,
        "repairableGaps": 0,
        "suppressedGaps": 0,
        "skippedGaps": 0,
        "searched": 0,
        "ingestedSources": 0,
        "linkedRepairs": 0,
        "blockedGaps": 0,
        "closedGaps": 0,
        "queuedTasks": 0,
        "requestedLimit": 0,
        "effectiveLimit": 0,
        "coalesced": false,
        "truncated": false,
        "budgetExhausted": false,
        "taskIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "errors": [
          "sample"
        ]
      }
    }
  },
  "homeassistant.homeGraph.refinement.task.cancel": {
    "methodId": "homeassistant.homeGraph.refinement.task.cancel",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/refinement/tasks/{id}/cancel"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.refinement.task.get": {
    "methodId": "homeassistant.homeGraph.refinement.task.get",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/refinement/tasks/{id}"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.refinement.tasks.list": {
    "methodId": "homeassistant.homeGraph.refinement.tasks.list",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/refinement/tasks"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "tasks": [
        {
          "id": "sample",
          "spaceId": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "subjectTitle": "sample",
          "subjectType": "sample",
          "gapId": "sample",
          "issueId": "sample",
          "state": "detected",
          "priority": "low",
          "trigger": "ingest",
          "budget": {},
          "attemptCount": 0,
          "blockedReason": "sample",
          "nextRepairAttemptAt": 0,
          "acceptedSourceIds": [
            "sample"
          ],
          "ingestedSourceIds": [
            "sample"
          ],
          "rejectedSourceUrls": [
            "sample"
          ],
          "promotedFactCount": 0,
          "sourceAssessments": [
            "sample"
          ],
          "trace": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.refreshDevicePassport": {
    "methodId": "homeassistant.homeGraph.refreshDevicePassport",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/device-passport"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.reindex": {
    "methodId": "homeassistant.homeGraph.reindex",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/reindex"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "scanned": 0,
      "reparsed": 0,
      "skipped": 0,
      "failed": 0,
      "notExtractable": 0,
      "changedSourceCount": 0,
      "forcedSourceCount": 0,
      "skippedGeneratedPageArtifactCount": 0,
      "refreshedGeneratedPageCount": 0,
      "generatedPagePolicyVersion": "sample",
      "coalesced": false,
      "truncated": false,
      "budgetExhausted": false,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "failures": [
        "sample"
      ],
      "linked": [
        "sample"
      ],
      "semantic": {},
      "generated": {}
    }
  },
  "homeassistant.homeGraph.reset": {
    "methodId": "homeassistant.homeGraph.reset",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/reset"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "dryRun": false,
      "deleted": {},
      "artifactDeleteCandidates": 0,
      "artifactCleanup": {
        "referenced": 0,
        "held": 0,
        "unavailable": 0,
        "skipped": 0
      },
      "deletedArtifacts": 0,
      "preservedArtifacts": 0,
      "artifactsDeleted": false
    }
  },
  "homeassistant.homeGraph.reviewHomeGraphFact": {
    "methodId": "homeassistant.homeGraph.reviewHomeGraphFact",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/facts/review"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.sources.list": {
    "methodId": "homeassistant.homeGraph.sources.list",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/sources"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.status": {
    "methodId": "homeassistant.homeGraph.status",
    "http": {
      "method": "GET",
      "path": "/api/homeassistant/home-graph/status"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "sourceCount": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "issueCount": 0,
      "extractionCount": 0,
      "lastSnapshotAt": 0,
      "readiness": {},
      "capabilities": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.syncHomeGraph": {
    "methodId": "homeassistant.homeGraph.syncHomeGraph",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/sync"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "home": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "created": {},
      "generated": {
        "devicePassports": 0,
        "roomPages": 0,
        "artifacts": 0,
        "sources": 0,
        "deferredDevicePassports": 0,
        "deferredRoomPages": 0,
        "truncated": false,
        "errors": [
          "sample"
        ]
      },
      "counts": {}
    }
  },
  "homeassistant.homeGraph.unlinkHomeGraphKnowledge": {
    "methodId": "homeassistant.homeGraph.unlinkHomeGraphKnowledge",
    "http": {
      "method": "POST",
      "path": "/api/homeassistant/home-graph/unlink"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "edge": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "target": {}
    }
  },
  "knowledge.ask": {
    "methodId": "knowledge.ask",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ask"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "query": "sample",
      "answer": {
        "text": "sample",
        "mode": "sample",
        "confidence": 0,
        "sources": [
          {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "linkedObjects": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "facts": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "gaps": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "synthesized": false
      },
      "results": [
        {
          "kind": "sample",
          "id": "sample",
          "score": 0,
          "reason": "sample",
          "source": {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          },
          "node": {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        }
      ]
    }
  },
  "knowledge.candidate.decide": {
    "methodId": "knowledge.candidate.decide",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/candidates/{id}/decide"
    },
    "status": 200,
    "body": {
      "candidate": {
        "id": "sample",
        "candidateType": "sample",
        "status": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "title": "sample",
        "summary": "sample",
        "score": 0,
        "evidence": [
          "sample"
        ],
        "suggestedMemoryClass": "sample",
        "suggestedScope": "sample",
        "decidedAt": 0,
        "decidedBy": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.candidate.get": {
    "methodId": "knowledge.candidate.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/candidates/{id}"
    },
    "status": 200,
    "body": {
      "candidate": {
        "id": "sample",
        "candidateType": "sample",
        "status": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "title": "sample",
        "summary": "sample",
        "score": 0,
        "evidence": [
          "sample"
        ],
        "suggestedMemoryClass": "sample",
        "suggestedScope": "sample",
        "decidedAt": 0,
        "decidedBy": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.candidates.list": {
    "methodId": "knowledge.candidates.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/candidates"
    },
    "status": 200,
    "body": {
      "candidates": [
        {
          "id": "sample",
          "candidateType": "sample",
          "status": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "title": "sample",
          "summary": "sample",
          "score": 0,
          "evidence": [
            "sample"
          ],
          "suggestedMemoryClass": "sample",
          "suggestedScope": "sample",
          "decidedAt": 0,
          "decidedBy": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "total": 0,
      "nextOffset": 0
    }
  },
  "knowledge.connector.doctor": {
    "methodId": "knowledge.connector.doctor",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/connectors/{id}/doctor"
    },
    "status": 200,
    "body": {
      "report": {
        "connectorId": "sample",
        "ready": false,
        "summary": "sample",
        "checks": [
          {
            "id": "sample",
            "label": "sample",
            "status": "pass",
            "detail": "sample",
            "metadata": {}
          }
        ],
        "hints": [
          "sample"
        ],
        "metadata": {}
      }
    }
  },
  "knowledge.connector.get": {
    "methodId": "knowledge.connector.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/connectors/{id}"
    },
    "status": 200,
    "body": {
      "connector": {
        "id": "sample",
        "displayName": "sample",
        "version": "sample",
        "description": "sample",
        "sourceType": "url",
        "inputSchema": {},
        "examples": [
          "sample"
        ],
        "capabilities": [
          "sample"
        ],
        "setup": {
          "version": "sample",
          "summary": "sample",
          "transportHints": [
            "sample"
          ],
          "steps": [
            "sample"
          ],
          "fields": [
            {
              "key": "sample",
              "label": "sample",
              "kind": "text",
              "optional": false,
              "source": "inline",
              "description": "sample"
            }
          ],
          "metadata": {}
        },
        "metadata": {}
      }
    }
  },
  "knowledge.connectors.list": {
    "methodId": "knowledge.connectors.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/connectors"
    },
    "status": 200,
    "body": {
      "connectors": [
        {
          "id": "sample",
          "displayName": "sample",
          "version": "sample",
          "description": "sample",
          "sourceType": "url",
          "inputSchema": {},
          "examples": [
            "sample"
          ],
          "capabilities": [
            "sample"
          ],
          "setup": {
            "version": "sample",
            "summary": "sample",
            "transportHints": [
              "sample"
            ],
            "steps": [
              "sample"
            ],
            "fields": [
              {
                "key": "sample",
                "label": "sample",
                "kind": "text",
                "optional": false,
                "source": "inline",
                "description": "sample"
              }
            ],
            "metadata": {}
          },
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.extraction.get": {
    "methodId": "knowledge.extraction.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/extractions/{id}"
    },
    "status": 200,
    "body": {
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.extractions.list": {
    "methodId": "knowledge.extractions.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/extractions"
    },
    "status": 200,
    "body": {
      "extractions": [
        {
          "id": "sample",
          "sourceId": "sample",
          "artifactId": "sample",
          "extractorId": "sample",
          "format": "sample",
          "title": "sample",
          "summary": "sample",
          "excerpt": "sample",
          "sections": [
            "sample"
          ],
          "links": [
            "sample"
          ],
          "estimatedTokens": 0,
          "structure": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.graphql.mutate": {
    "methodId": "knowledge.graphql.mutate",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/graphql/mutate"
    },
    "status": 200,
    "body": {
      "data": {},
      "errors": [
        "sample"
      ],
      "extensions": {}
    }
  },
  "knowledge.graphql.query": {
    "methodId": "knowledge.graphql.query",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/graphql"
    },
    "status": 200,
    "body": {
      "data": {},
      "errors": [
        "sample"
      ],
      "extensions": {}
    }
  },
  "knowledge.graphql.schema": {
    "methodId": "knowledge.graphql.schema",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/graphql/schema"
    },
    "status": 200,
    "body": {
      "language": "sample",
      "domain": "sample",
      "schema": "sample"
    }
  },
  "knowledge.ingest.artifact": {
    "methodId": "knowledge.ingest.artifact",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/artifact"
    },
    "status": 200,
    "body": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.ingest.bookmarks": {
    "methodId": "knowledge.ingest.bookmarks",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/bookmarks"
    },
    "status": 200,
    "body": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.ingest.browserHistory": {
    "methodId": "knowledge.ingest.browserHistory",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/browser-history"
    },
    "status": 200,
    "body": {
      "imported": 0,
      "failed": 0,
      "captured": 0,
      "capturedSources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "outcomes": [
        {
          "canonicalUri": "sample",
          "sourceId": "sample",
          "capture": "completed",
          "compilation": "completed",
          "error": "sample"
        }
      ],
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ],
      "profiles": [
        {
          "family": "sample",
          "browser": "sample",
          "profileName": "sample",
          "profilePath": "sample",
          "historyPath": "sample",
          "bookmarksPath": "sample"
        }
      ]
    }
  },
  "knowledge.ingest.connector": {
    "methodId": "knowledge.ingest.connector",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/connector"
    },
    "status": 200,
    "body": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.ingest.url": {
    "methodId": "knowledge.ingest.url",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/url"
    },
    "status": 200,
    "body": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.ingest.urls": {
    "methodId": "knowledge.ingest.urls",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/ingest/urls"
    },
    "status": 200,
    "body": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.issue.review": {
    "methodId": "knowledge.issue.review",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/issues/{id}/review"
    },
    "status": 200,
    "body": {
      "ok": false,
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "suppression": {},
      "appliedFacts": {}
    }
  },
  "knowledge.issues.list": {
    "methodId": "knowledge.issues.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/issues"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.item.get": {
    "methodId": "knowledge.item.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/items/{id}"
    },
    "status": 200,
    "body": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "relatedEdges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "linkedSources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "linkedNodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.job-run.cancel": {
    "methodId": "knowledge.job-run.cancel",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/job-runs/{runId}/cancel"
    },
    "status": 200,
    "body": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "status": "queued",
        "mode": "inline",
        "requestedAt": 0,
        "startedAt": 0,
        "completedAt": 0,
        "error": "sample",
        "result": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.job-runs.list": {
    "methodId": "knowledge.job-runs.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/job-runs"
    },
    "status": 200,
    "body": {
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "status": "queued",
          "mode": "inline",
          "requestedAt": 0,
          "startedAt": 0,
          "completedAt": 0,
          "error": "sample",
          "result": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.job.get": {
    "methodId": "knowledge.job.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/jobs/{jobId}"
    },
    "status": 200,
    "body": {
      "job": {
        "id": "sample",
        "kind": "lint",
        "title": "sample",
        "description": "sample",
        "defaultMode": "inline",
        "metadata": {}
      }
    }
  },
  "knowledge.job.run": {
    "methodId": "knowledge.job.run",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/jobs/{jobId}/run"
    },
    "status": 200,
    "body": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "status": "queued",
        "mode": "inline",
        "requestedAt": 0,
        "startedAt": 0,
        "completedAt": 0,
        "error": "sample",
        "result": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.jobs.list": {
    "methodId": "knowledge.jobs.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/jobs"
    },
    "status": 200,
    "body": {
      "jobs": [
        {
          "id": "sample",
          "kind": "lint",
          "title": "sample",
          "description": "sample",
          "defaultMode": "inline",
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.lint": {
    "methodId": "knowledge.lint",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/lint"
    },
    "status": 200,
    "body": {
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.map": {
    "methodId": "knowledge.map",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/map"
    },
    "status": 200,
    "body": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "generatedAt": 0,
      "width": 0,
      "height": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "totalNodeCount": 0,
      "totalEdgeCount": 0,
      "nextCursor": "sample",
      "facets": {
        "recordKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceTypes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueCodes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueSeverities": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "edgeRelations": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "tags": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "homeAssistant": {}
      },
      "nodes": [
        {
          "id": "sample",
          "recordKind": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "x": 0,
          "y": 0,
          "radius": 0,
          "metadata": {}
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromId": "sample",
          "toId": "sample",
          "source": "sample",
          "target": "sample",
          "fromTitle": "sample",
          "toTitle": "sample",
          "sourceTitle": "sample",
          "targetTitle": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {}
        }
      ],
      "svg": "sample"
    }
  },
  "knowledge.nodes.list": {
    "methodId": "knowledge.nodes.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/nodes"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.packet": {
    "methodId": "knowledge.packet",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/packet"
    },
    "status": 200,
    "body": {
      "task": "sample",
      "writeScope": [
        "sample"
      ],
      "generatedAt": 0,
      "detail": "compact",
      "strategy": "sample",
      "budgetLimit": 0,
      "estimatedTokens": 0,
      "truncated": false,
      "totalCandidates": 0,
      "droppedCount": 0,
      "droppedForBudget": 0,
      "budgetExhausted": false,
      "items": [
        {
          "kind": "sample",
          "id": "sample",
          "title": "sample",
          "summary": "sample",
          "uri": "sample",
          "reason": "sample",
          "score": 0,
          "estimatedTokens": 0,
          "related": [
            "sample"
          ],
          "evidence": [
            "sample"
          ],
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.projection.materialize": {
    "methodId": "knowledge.projection.materialize",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/projections/materialize"
    },
    "status": 200,
    "body": {
      "bundle": {
        "id": "sample",
        "target": {
          "targetId": "sample",
          "kind": "sample",
          "title": "sample",
          "description": "sample",
          "itemId": "sample",
          "defaultPath": "sample",
          "defaultFilename": "sample",
          "metadata": {}
        },
        "generatedAt": 0,
        "pageCount": 0,
        "pages": [
          {
            "path": "sample",
            "title": "sample",
            "format": "sample",
            "content": "sample",
            "itemIds": [
              "sample"
            ],
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactCreated": false,
      "preservedUnscopedSourceIds": [
        "sample"
      ],
      "note": "sample"
    }
  },
  "knowledge.projection.render": {
    "methodId": "knowledge.projection.render",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/projections/render"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "target": {
        "targetId": "sample",
        "kind": "sample",
        "title": "sample",
        "description": "sample",
        "itemId": "sample",
        "defaultPath": "sample",
        "defaultFilename": "sample",
        "metadata": {}
      },
      "generatedAt": 0,
      "pageCount": 0,
      "pages": [
        {
          "path": "sample",
          "title": "sample",
          "format": "sample",
          "content": "sample",
          "itemIds": [
            "sample"
          ],
          "metadata": {}
        }
      ],
      "metadata": {}
    }
  },
  "knowledge.projections.list": {
    "methodId": "knowledge.projections.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/projections"
    },
    "status": 200,
    "body": {
      "targets": [
        {
          "targetId": "sample",
          "kind": "sample",
          "title": "sample",
          "description": "sample",
          "itemId": "sample",
          "defaultPath": "sample",
          "defaultFilename": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.refinement.run": {
    "methodId": "knowledge.refinement.run",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/refinement/run"
    },
    "status": 200,
    "body": {
      "scannedGaps": 0,
      "candidateGaps": 0,
      "processedGaps": 0,
      "createdGaps": 0,
      "repairableGaps": 0,
      "suppressedGaps": 0,
      "skippedGaps": 0,
      "searched": 0,
      "ingestedSources": 0,
      "linkedRepairs": 0,
      "blockedGaps": 0,
      "closedGaps": 0,
      "queuedTasks": 0,
      "requestedLimit": 0,
      "effectiveLimit": 0,
      "coalesced": false,
      "truncated": false,
      "budgetExhausted": false,
      "taskIds": [
        "sample"
      ],
      "ingestedSourceIds": [
        "sample"
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.refinement.task.cancel": {
    "methodId": "knowledge.refinement.task.cancel",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/refinement/tasks/{id}/cancel"
    },
    "status": 200,
    "body": {
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.refinement.task.get": {
    "methodId": "knowledge.refinement.task.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/refinement/tasks/{id}"
    },
    "status": 200,
    "body": {
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.refinement.tasks.list": {
    "methodId": "knowledge.refinement.tasks.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/refinement/tasks"
    },
    "status": 200,
    "body": {
      "tasks": [
        {
          "id": "sample",
          "spaceId": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "subjectTitle": "sample",
          "subjectType": "sample",
          "gapId": "sample",
          "issueId": "sample",
          "state": "detected",
          "priority": "low",
          "trigger": "ingest",
          "budget": {},
          "attemptCount": 0,
          "blockedReason": "sample",
          "nextRepairAttemptAt": 0,
          "acceptedSourceIds": [
            "sample"
          ],
          "ingestedSourceIds": [
            "sample"
          ],
          "rejectedSourceUrls": [
            "sample"
          ],
          "promotedFactCount": 0,
          "sourceAssessments": [
            "sample"
          ],
          "trace": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.reindex": {
    "methodId": "knowledge.reindex",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/reindex"
    },
    "status": 200,
    "body": {
      "status": {
        "ready": false,
        "storagePath": "sample",
        "sourceCount": 0,
        "nodeCount": 0,
        "edgeCount": 0,
        "issueCount": 0,
        "extractionCount": 0,
        "jobRunCount": 0,
        "refinementTaskCount": 0,
        "usageCount": 0,
        "candidateCount": 0,
        "reportCount": 0,
        "scheduleCount": 0
      },
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.report.get": {
    "methodId": "knowledge.report.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/reports/{id}"
    },
    "status": 200,
    "body": {
      "report": {
        "id": "sample",
        "kind": "sample",
        "title": "sample",
        "summary": "sample",
        "highlights": [
          "sample"
        ],
        "metrics": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.reports.list": {
    "methodId": "knowledge.reports.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/reports"
    },
    "status": 200,
    "body": {
      "reports": [
        {
          "id": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "highlights": [
            "sample"
          ],
          "metrics": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.schedule.delete": {
    "methodId": "knowledge.schedule.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/knowledge/schedules/{id}"
    },
    "status": 200,
    "body": {
      "deleted": false
    }
  },
  "knowledge.schedule.enable": {
    "methodId": "knowledge.schedule.enable",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/schedules/{id}/enabled"
    },
    "status": 200,
    "body": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedule.get": {
    "methodId": "knowledge.schedule.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/schedules/{id}"
    },
    "status": 200,
    "body": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedule.save": {
    "methodId": "knowledge.schedule.save",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/schedules"
    },
    "status": 200,
    "body": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedules.list": {
    "methodId": "knowledge.schedules.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/schedules"
    },
    "status": 200,
    "body": {
      "schedules": [
        {
          "id": "sample",
          "jobId": "sample",
          "label": "sample",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "lastRunAt": 0,
          "nextRunAt": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.search": {
    "methodId": "knowledge.search",
    "http": {
      "method": "POST",
      "path": "/api/knowledge/search"
    },
    "status": 200,
    "body": {
      "results": [
        {
          "kind": "sample",
          "id": "sample",
          "score": 0,
          "reason": "sample",
          "source": {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          },
          "node": {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        }
      ]
    }
  },
  "knowledge.source.extraction.get": {
    "methodId": "knowledge.source.extraction.get",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/sources/{id}/extraction"
    },
    "status": 200,
    "body": {
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.sources.list": {
    "methodId": "knowledge.sources.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/sources"
    },
    "status": 200,
    "body": {
      "items": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.status": {
    "methodId": "knowledge.status",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/status"
    },
    "status": 200,
    "body": {
      "ready": false,
      "storagePath": "sample",
      "sourceCount": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "issueCount": 0,
      "extractionCount": 0,
      "jobRunCount": 0,
      "refinementTaskCount": 0,
      "usageCount": 0,
      "candidateCount": 0,
      "reportCount": 0,
      "scheduleCount": 0
    }
  },
  "knowledge.usage.list": {
    "methodId": "knowledge.usage.list",
    "http": {
      "method": "GET",
      "path": "/api/knowledge/usage"
    },
    "status": 200,
    "body": {
      "usage": [
        {
          "id": "sample",
          "targetKind": "sample",
          "targetId": "sample",
          "usageKind": "sample",
          "task": "sample",
          "sessionId": "sample",
          "score": 0,
          "metadata": {},
          "createdAt": 0
        }
      ]
    }
  },
  "projectPlanning.decisions.list": {
    "methodId": "projectPlanning.decisions.list",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/decisions"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "decisions": [
        {
          "id": "sample",
          "title": "sample",
          "context": "sample",
          "decision": "sample",
          "alternatives": [
            "sample"
          ],
          "reasoning": "sample",
          "consequences": [
            "sample"
          ],
          "status": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.decisions.record": {
    "methodId": "projectPlanning.decisions.record",
    "http": {
      "method": "POST",
      "path": "/api/projects/planning/decisions"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "decision": {
        "id": "sample",
        "title": "sample",
        "context": "sample",
        "decision": "sample",
        "alternatives": [
          "sample"
        ],
        "reasoning": "sample",
        "consequences": [
          "sample"
        ],
        "status": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.language.get": {
    "methodId": "projectPlanning.language.get",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/language"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "language": {
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "terms": [
          "sample"
        ],
        "ambiguities": [
          "sample"
        ],
        "examples": [
          "sample"
        ],
        "updatedAt": 0,
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.state.get": {
    "methodId": "projectPlanning.state.get",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/state"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "state": {
        "id": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "goal": "sample",
        "scope": "sample",
        "knownContext": [
          "sample"
        ],
        "openQuestions": [
          {
            "id": "sample",
            "prompt": "sample",
            "whyItMatters": "sample",
            "recommendedAnswer": "sample",
            "consequence": "sample",
            "status": "sample",
            "answer": "sample",
            "answeredAt": 0,
            "metadata": {}
          }
        ],
        "answeredQuestions": [
          {
            "id": "sample",
            "prompt": "sample",
            "whyItMatters": "sample",
            "recommendedAnswer": "sample",
            "consequence": "sample",
            "status": "sample",
            "answer": "sample",
            "answeredAt": 0,
            "metadata": {}
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "title": "sample",
            "context": "sample",
            "decision": "sample",
            "alternatives": [
              "sample"
            ],
            "reasoning": "sample",
            "consequences": [
              "sample"
            ],
            "status": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          }
        ],
        "assumptions": [
          "sample"
        ],
        "constraints": [
          "sample"
        ],
        "risks": [
          "sample"
        ],
        "tasks": [
          {
            "id": "sample",
            "title": "sample",
            "why": "sample",
            "status": "sample",
            "dependencies": [
              "sample"
            ],
            "likelyFiles": [
              "sample"
            ],
            "verification": [
              "sample"
            ],
            "canRunConcurrently": false,
            "needsReview": false,
            "blockedOnUserInput": false,
            "recommendedAgent": "sample",
            "metadata": {}
          }
        ],
        "dependencies": [
          "sample"
        ],
        "verificationGates": [
          "sample"
        ],
        "agentAssignments": [
          "sample"
        ],
        "readiness": "sample",
        "readinessAssessment": {
          "basis": "native-structure-and-owner-approval",
          "semanticAssessment": "specified"
        },
        "executionApproved": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "revision": {
        "sourceId": "sample",
        "generation": "sample"
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.status": {
    "methodId": "projectPlanning.status",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/status"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "passiveOnly": false,
      "counts": {},
      "capabilities": [
        "sample"
      ]
    }
  },
  "projectPlanning.workPlan.clearCompleted": {
    "methodId": "projectPlanning.workPlan.clearCompleted",
    "http": {
      "method": "POST",
      "path": "/api/projects/planning/work-plan/clear-completed"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.snapshot": {
    "methodId": "projectPlanning.workPlan.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/work-plan"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ],
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "updatedAt": 0
    }
  },
  "projectPlanning.workPlan.task.create": {
    "methodId": "projectPlanning.workPlan.task.create",
    "http": {
      "method": "POST",
      "path": "/api/projects/planning/work-plan/tasks"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.delete": {
    "methodId": "projectPlanning.workPlan.task.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/projects/planning/work-plan/tasks/{taskId}"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.get": {
    "methodId": "projectPlanning.workPlan.task.get",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/work-plan/tasks/{taskId}"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      }
    }
  },
  "projectPlanning.workPlan.task.status": {
    "methodId": "projectPlanning.workPlan.task.status",
    "http": {
      "method": "POST",
      "path": "/api/projects/planning/work-plan/tasks/{taskId}/status"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.update": {
    "methodId": "projectPlanning.workPlan.task.update",
    "http": {
      "method": "PATCH",
      "path": "/api/projects/planning/work-plan/tasks/{taskId}"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.tasks.list": {
    "methodId": "projectPlanning.workPlan.tasks.list",
    "http": {
      "method": "GET",
      "path": "/api/projects/planning/work-plan/tasks"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ],
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "updatedAt": 0
    }
  },
  "projectPlanning.workPlan.tasks.reorder": {
    "methodId": "projectPlanning.workPlan.tasks.reorder",
    "http": {
      "method": "POST",
      "path": "/api/projects/planning/work-plan/tasks/reorder"
    },
    "status": 200,
    "body": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "mcp.config.get": {
    "methodId": "mcp.config.get",
    "http": {
      "method": "GET",
      "path": "/api/mcp/config"
    },
    "status": 200,
    "body": {
      "locations": [
        {
          "scope": "sample",
          "kind": "sample",
          "path": "sample",
          "writable": false
        }
      ],
      "servers": [
        {
          "name": "sample",
          "command": "sample",
          "url": "sample",
          "args": [
            "sample"
          ],
          "envKeys": [
            "sample"
          ],
          "headerKeys": [
            "sample"
          ],
          "clientMetadataUrl": "sample",
          "role": "sample",
          "trustMode": "sample",
          "allowedPaths": [
            "sample"
          ],
          "allowedHosts": [
            "sample"
          ],
          "deniedTools": [
            "sample"
          ],
          "allowedTools": [
            "sample"
          ],
          "source": {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        }
      ],
      "heldForTrust": [
        "sample"
      ]
    }
  },
  "mcp.servers.list": {
    "methodId": "mcp.servers.list",
    "http": {
      "method": "GET",
      "path": "/api/mcp/servers"
    },
    "status": 200,
    "body": {
      "servers": [
        {
          "name": "sample",
          "connected": false,
          "transport": "stdio",
          "protocolVersion": "sample",
          "protocolEra": "modern",
          "phase": "idle",
          "lastError": "sample",
          "reconnect": {
            "state": "configured",
            "attempt": 0,
            "maxAttempts": 0,
            "nextAttemptAt": 0,
            "stoppedReason": "sample"
          }
        }
      ],
      "security": [
        {}
      ],
      "sandboxBindings": [
        {}
      ]
    }
  },
  "mcp.servers.oauth.authenticate": {
    "methodId": "mcp.servers.oauth.authenticate",
    "http": {
      "method": "POST",
      "path": "/api/mcp/servers/{serverName}/oauth/authenticate"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "authorizationUrl": "sample",
      "issuer": "sample",
      "redirectUri": "sample",
      "pending": false
    }
  },
  "mcp.servers.oauth.discovery.get": {
    "methodId": "mcp.servers.oauth.discovery.get",
    "http": {
      "method": "GET",
      "path": "/api/mcp/servers/{serverName}/oauth/discovery"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "discovery": {
        "resourceUrl": "sample",
        "challenge": {
          "scheme": "sample",
          "resourceMetadataUrl": "sample",
          "scope": "sample",
          "realm": "sample",
          "error": "sample",
          "errorDescription": "sample",
          "raw": "sample"
        },
        "resourceMetadataUrl": "sample",
        "resourceMetadata": {
          "resource": "sample",
          "authorization_servers": [
            "sample"
          ],
          "scopes_supported": [
            "sample"
          ],
          "bearer_methods_supported": [
            "sample"
          ],
          "resource_documentation": "sample"
        },
        "authorizationServerUrl": "sample",
        "authorizationServerMetadataUrl": "sample",
        "authorizationServer": {
          "issuer": "sample",
          "authorization_endpoint": "sample",
          "token_endpoint": "sample",
          "registration_endpoint": "sample",
          "revocation_endpoint": "sample",
          "jwks_uri": "sample",
          "scopes_supported": [
            "sample"
          ],
          "response_types_supported": [
            "sample"
          ],
          "grant_types_supported": [
            "sample"
          ],
          "code_challenge_methods_supported": [
            "sample"
          ],
          "token_endpoint_auth_methods_supported": [
            "sample"
          ],
          "authorization_response_iss_parameter_supported": false,
          "client_id_metadata_document_supported": false
        },
        "pkceSupported": false,
        "supportsDynamicClientRegistration": false,
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.quarantine.accept": {
    "methodId": "mcp.servers.quarantine.accept",
    "http": {
      "method": "POST",
      "path": "/api/mcp/servers/{serverName}/accept-tools"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "accepted": false
    }
  },
  "mcp.servers.reload": {
    "methodId": "mcp.servers.reload",
    "http": {
      "method": "POST",
      "path": "/api/mcp/reload"
    },
    "status": 200,
    "body": {
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.remove": {
    "methodId": "mcp.servers.remove",
    "http": {
      "method": "DELETE",
      "path": "/api/mcp/config/servers/{serverName}"
    },
    "status": 200,
    "body": {
      "scope": "project",
      "path": "sample",
      "removed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.reveal": {
    "methodId": "mcp.servers.reveal",
    "http": {
      "method": "GET",
      "path": "/api/mcp/servers/reveal"
    },
    "status": 200,
    "body": {
      "locations": [
        {
          "scope": "sample",
          "kind": "sample",
          "path": "sample",
          "writable": false
        }
      ],
      "servers": [
        {
          "name": "sample",
          "command": "sample",
          "url": "sample",
          "args": [
            "sample"
          ],
          "envKeys": [
            "sample"
          ],
          "env": {},
          "headerKeys": [
            "sample"
          ],
          "headers": {},
          "clientMetadataUrl": "sample",
          "role": "sample",
          "trustMode": "sample",
          "allowedPaths": [
            "sample"
          ],
          "allowedHosts": [
            "sample"
          ],
          "deniedTools": [
            "sample"
          ],
          "allowedTools": [
            "sample"
          ],
          "source": {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        }
      ]
    }
  },
  "mcp.servers.role.set": {
    "methodId": "mcp.servers.role.set",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/role"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.block": {
    "methodId": "mcp.servers.tools.block",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/block"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.exempt": {
    "methodId": "mcp.servers.tools.exempt",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/exempt"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.repin": {
    "methodId": "mcp.servers.tools.repin",
    "http": {
      "method": "POST",
      "path": "/api/mcp/servers/{serverName}/repin-tools"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "pins": {
        "serverName": "sample",
        "endpoint": "sample",
        "updatedAt": 0,
        "tools": {}
      }
    }
  },
  "mcp.servers.tools.unblock": {
    "methodId": "mcp.servers.tools.unblock",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/unblock"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.unexempt": {
    "methodId": "mcp.servers.tools.unexempt",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/unexempt"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.trust.set": {
    "methodId": "mcp.servers.trust.set",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers/{serverName}/trust"
    },
    "status": 200,
    "body": {
      "serverName": "sample",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.upsert": {
    "methodId": "mcp.servers.upsert",
    "http": {
      "method": "POST",
      "path": "/api/mcp/config/servers"
    },
    "status": 200,
    "body": {
      "scope": "project",
      "path": "sample",
      "removed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.tools.drifted.list": {
    "methodId": "mcp.tools.drifted.list",
    "http": {
      "method": "GET",
      "path": "/api/mcp/drifted-tools"
    },
    "status": 200,
    "body": {
      "driftedTools": [
        {
          "serverName": "sample",
          "endpoint": "sample",
          "toolName": "sample",
          "expectedHash": "sample",
          "actualHash": "sample",
          "detectedAt": 0
        }
      ]
    }
  },
  "mcp.tools.list": {
    "methodId": "mcp.tools.list",
    "http": {
      "method": "GET",
      "path": "/api/mcp/tools"
    },
    "status": 200,
    "body": {
      "tools": [
        {
          "qualifiedName": "sample",
          "serverName": "sample",
          "toolName": "sample",
          "description": "sample"
        }
      ]
    }
  },
  "media.analyze": {
    "methodId": "media.analyze",
    "http": {
      "method": "POST",
      "path": "/api/media/analyze"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "text": "sample",
      "metadata": {}
    }
  },
  "media.collect": {
    "methodId": "media.collect",
    "http": {
      "method": "POST",
      "path": "/api/media/collect"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "artifacts": [
        {
          "id": "sample",
          "artifactId": "sample",
          "mimeType": "sample",
          "dataBase64": "sample",
          "uri": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ],
      "metadata": {},
      "pending": {
        "providerId": "sample",
        "taskId": "sample",
        "resume": {}
      }
    }
  },
  "media.generate": {
    "methodId": "media.generate",
    "http": {
      "method": "POST",
      "path": "/api/media/generate"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "artifacts": [
        {
          "id": "sample",
          "artifactId": "sample",
          "mimeType": "sample",
          "dataBase64": "sample",
          "uri": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ],
      "metadata": {},
      "pending": {
        "providerId": "sample",
        "taskId": "sample",
        "resume": {}
      }
    }
  },
  "media.providers.list": {
    "methodId": "media.providers.list",
    "http": {
      "method": "GET",
      "path": "/api/media/providers"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ]
        }
      ]
    }
  },
  "media.transform": {
    "methodId": "media.transform",
    "http": {
      "method": "POST",
      "path": "/api/media/transform"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "artifact": {
        "id": "sample",
        "artifactId": "sample",
        "mimeType": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "multimodal.analyze": {
    "methodId": "multimodal.analyze",
    "http": {
      "method": "POST",
      "path": "/api/multimodal/analyze"
    },
    "status": 200,
    "body": {
      "analysis": {
        "id": "sample",
        "kind": "sample",
        "artifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "providerIds": [
          "sample"
        ],
        "summary": "sample",
        "text": "sample",
        "labels": [
          "sample"
        ],
        "entities": [
          "sample"
        ],
        "segments": [
          {
            "kind": "sample",
            "title": "sample",
            "text": "sample",
            "startMs": 0,
            "endMs": 0,
            "confidence": 0,
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "packet": {
        "detail": "sample",
        "budgetLimit": 0,
        "estimatedTokens": 0,
        "rendered": "sample",
        "highlights": [
          "sample"
        ]
      },
      "writeback": {
        "state": "done",
        "value": {
          "analysisArtifact": {
            "id": "sample",
            "kind": "sample",
            "mimeType": "sample",
            "filename": "sample",
            "sizeBytes": 0,
            "sha256": "sample",
            "createdAt": 0,
            "expiresAt": 0,
            "sourceUri": "sample",
            "acquisitionMode": "inline-data",
            "fetchMode": "not-applicable",
            "metadata": {}
          },
          "knowledgeSourceId": "sample",
          "metadata": {}
        },
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "multimodal.packet": {
    "methodId": "multimodal.packet",
    "http": {
      "method": "POST",
      "path": "/api/multimodal/packet"
    },
    "status": 200,
    "body": {
      "packet": {
        "detail": "sample",
        "budgetLimit": 0,
        "estimatedTokens": 0,
        "rendered": "sample",
        "highlights": [
          "sample"
        ]
      }
    }
  },
  "multimodal.providers.list": {
    "methodId": "multimodal.providers.list",
    "http": {
      "method": "GET",
      "path": "/api/multimodal/providers"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "transport": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "metadata": {}
        }
      ]
    }
  },
  "multimodal.status": {
    "methodId": "multimodal.status",
    "http": {
      "method": "GET",
      "path": "/api/multimodal"
    },
    "status": 200,
    "body": {
      "enabled": false,
      "providerCount": 0,
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "transport": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "metadata": {}
        }
      ],
      "note": "sample"
    }
  },
  "multimodal.writeback": {
    "methodId": "multimodal.writeback",
    "http": {
      "method": "POST",
      "path": "/api/multimodal/writeback"
    },
    "status": 200,
    "body": {
      "writeback": {
        "analysisArtifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "knowledgeSourceId": "sample",
        "metadata": {}
      }
    }
  },
  "memory.consolidation.decide": {
    "methodId": "memory.consolidation.decide",
    "http": null,
    "status": 200,
    "body": {
      "decided": false,
      "proposalId": "sample",
      "action": "sample",
      "changed": [
        "sample"
      ],
      "removed": [
        "sample"
      ],
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ]
      }
    }
  },
  "memory.consolidation.receipts": {
    "methodId": "memory.consolidation.receipts",
    "http": {
      "method": "GET",
      "path": "/api/memory/consolidation/receipts"
    },
    "status": 200,
    "body": {
      "receipts": [
        {
          "runId": "sample",
          "ranAt": "sample",
          "trigger": "sample",
          "idle": false,
          "scanned": 0,
          "merged": [
            {}
          ],
          "archived": [
            {}
          ],
          "decayed": [
            {}
          ],
          "proposed": [
            {
              "kind": "contradiction",
              "ids": [
                "sample"
              ],
              "route": "sample",
              "reason": "sample"
            }
          ],
          "usageSignalAvailable": false,
          "note": "sample"
        }
      ],
      "pendingProposals": [
        {
          "id": "sample",
          "kind": "contradiction",
          "ids": [
            "sample"
          ],
          "route": "sample",
          "reason": "sample"
        }
      ],
      "decidedProposalCount": 0
    }
  },
  "memory.doctor": {
    "methodId": "memory.doctor",
    "http": {
      "method": "GET",
      "path": "/api/memory/doctor"
    },
    "status": 200,
    "body": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      },
      "embeddings": {
        "activeProviderId": "sample",
        "providers": [
          {
            "id": "sample",
            "label": "sample",
            "state": "healthy",
            "dimensions": 0,
            "configured": false,
            "deterministic": false,
            "detail": "sample",
            "metadata": {}
          }
        ],
        "asyncProviders": [
          "sample"
        ],
        "syncProviders": [
          "sample"
        ],
        "warnings": [
          "sample"
        ]
      },
      "checkedAt": 0
    }
  },
  "memory.embeddings.default.set": {
    "methodId": "memory.embeddings.default.set",
    "http": {
      "method": "POST",
      "path": "/api/memory/embeddings/default"
    },
    "status": 200,
    "body": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      },
      "embeddings": {
        "activeProviderId": "sample",
        "providers": [
          {
            "id": "sample",
            "label": "sample",
            "state": "healthy",
            "dimensions": 0,
            "configured": false,
            "deterministic": false,
            "detail": "sample",
            "metadata": {}
          }
        ],
        "asyncProviders": [
          "sample"
        ],
        "syncProviders": [
          "sample"
        ],
        "warnings": [
          "sample"
        ]
      },
      "checkedAt": 0
    }
  },
  "memory.projections.get": {
    "methodId": "memory.projections.get",
    "http": {
      "method": "GET",
      "path": "/api/memory/projections/{id}"
    },
    "status": 200,
    "body": {
      "projection": {
        "id": "sample",
        "filename": "sample",
        "scope": "session",
        "cls": "decision",
        "summary": "sample",
        "tags": [
          "sample"
        ],
        "confidence": 0,
        "reviewState": "fresh",
        "validFrom": 0,
        "validUntil": 0,
        "status": "active"
      },
      "markdown": "sample"
    }
  },
  "memory.projections.list": {
    "methodId": "memory.projections.list",
    "http": {
      "method": "GET",
      "path": "/api/memory/projections"
    },
    "status": 200,
    "body": {
      "projections": [
        {
          "id": "sample",
          "filename": "sample",
          "scope": "session",
          "cls": "decision",
          "summary": "sample",
          "tags": [
            "sample"
          ],
          "confidence": 0,
          "reviewState": "fresh",
          "validFrom": 0,
          "validUntil": 0,
          "status": "active"
        }
      ]
    }
  },
  "memory.records.add": {
    "methodId": "memory.records.add",
    "http": {
      "method": "POST",
      "path": "/api/memory/records"
    },
    "status": 200,
    "body": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.delete": {
    "methodId": "memory.records.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/memory/records/{id}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "deleted": false
    }
  },
  "memory.records.export": {
    "methodId": "memory.records.export",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/export"
    },
    "status": 200,
    "body": {
      "bundle": {
        "schemaVersion": "v1",
        "exportedAt": 0,
        "scope": "session",
        "recordCount": 0,
        "linkCount": 0,
        "records": [
          {
            "id": "sample",
            "scope": "session",
            "project": "sample",
            "cls": "decision",
            "summary": "sample",
            "detail": "sample",
            "tags": [
              "sample"
            ],
            "provenance": [
              {
                "kind": "session",
                "ref": "sample",
                "label": "sample"
              }
            ],
            "reviewState": "fresh",
            "confidence": 0,
            "reviewedAt": 0,
            "reviewedBy": "sample",
            "staleReason": "sample",
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "links": [
          {
            "fromId": "sample",
            "toId": "sample",
            "relation": "sample",
            "createdAt": 0
          }
        ]
      }
    }
  },
  "memory.records.get": {
    "methodId": "memory.records.get",
    "http": {
      "method": "GET",
      "path": "/api/memory/records/{id}"
    },
    "status": 200,
    "body": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.import": {
    "methodId": "memory.records.import",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/import"
    },
    "status": 200,
    "body": {
      "result": {
        "importedRecords": 0,
        "skippedRecords": 0,
        "importedLinks": 0
      }
    }
  },
  "memory.records.links.add": {
    "methodId": "memory.records.links.add",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/{id}/links"
    },
    "status": 200,
    "body": {
      "link": {
        "fromId": "sample",
        "toId": "sample",
        "relation": "sample",
        "createdAt": 0
      }
    }
  },
  "memory.records.links.list": {
    "methodId": "memory.records.links.list",
    "http": {
      "method": "GET",
      "path": "/api/memory/records/{id}/links"
    },
    "status": 200,
    "body": {
      "links": [
        {
          "fromId": "sample",
          "toId": "sample",
          "relation": "sample",
          "createdAt": 0
        }
      ]
    }
  },
  "memory.records.list": {
    "methodId": "memory.records.list",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/list"
    },
    "status": 200,
    "body": {
      "records": [
        {
          "id": "sample",
          "scope": "session",
          "project": "sample",
          "cls": "decision",
          "summary": "sample",
          "detail": "sample",
          "tags": [
            "sample"
          ],
          "provenance": [
            {
              "kind": "session",
              "ref": "sample",
              "label": "sample"
            }
          ],
          "reviewState": "fresh",
          "confidence": 0,
          "reviewedAt": 0,
          "reviewedBy": "sample",
          "staleReason": "sample",
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "memory.records.search": {
    "methodId": "memory.records.search",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/search"
    },
    "status": 200,
    "body": {
      "records": [
        {
          "id": "sample",
          "scope": "session",
          "project": "sample",
          "cls": "decision",
          "summary": "sample",
          "detail": "sample",
          "tags": [
            "sample"
          ],
          "provenance": [
            {
              "kind": "session",
              "ref": "sample",
              "label": "sample"
            }
          ],
          "reviewState": "fresh",
          "confidence": 0,
          "reviewedAt": 0,
          "reviewedBy": "sample",
          "staleReason": "sample",
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "mode": "literal",
      "requestedSemantic": false,
      "indexUnavailableReason": "sample",
      "caveat": "sample",
      "recallFiltered": false,
      "excludedFlaggedCount": 0,
      "excludedBelowFloorCount": 0,
      "totalBeforeRecallFilter": 0,
      "recallFloor": 0
    }
  },
  "memory.records.search-semantic": {
    "methodId": "memory.records.search-semantic",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/search-semantic"
    },
    "status": 200,
    "body": {
      "results": [
        {
          "record": {
            "id": "sample",
            "scope": "session",
            "project": "sample",
            "cls": "decision",
            "summary": "sample",
            "detail": "sample",
            "tags": [
              "sample"
            ],
            "provenance": [
              {
                "kind": "session",
                "ref": "sample",
                "label": "sample"
              }
            ],
            "reviewState": "fresh",
            "confidence": 0,
            "reviewedAt": 0,
            "reviewedBy": "sample",
            "staleReason": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "distance": 0,
          "similarity": 0,
          "score": 0
        }
      ]
    }
  },
  "memory.records.update": {
    "methodId": "memory.records.update",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/{id}/update"
    },
    "status": 200,
    "body": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.update-review": {
    "methodId": "memory.records.update-review",
    "http": {
      "method": "POST",
      "path": "/api/memory/records/{id}/review"
    },
    "status": 200,
    "body": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.review-queue": {
    "methodId": "memory.review-queue",
    "http": {
      "method": "GET",
      "path": "/api/memory/review-queue"
    },
    "status": 200,
    "body": {
      "records": [
        {}
      ],
      "total": 0,
      "nextOffset": 0
    }
  },
  "memory.snapshots.list": {
    "methodId": "memory.snapshots.list",
    "http": {
      "method": "GET",
      "path": "/api/memory/snapshots"
    },
    "status": 200,
    "body": {
      "snapshots": [
        {
          "name": "sample",
          "reason": "sample",
          "createdAt": 0,
          "sizeBytes": 0,
          "recordCount": 0
        }
      ]
    }
  },
  "memory.snapshots.restore": {
    "methodId": "memory.snapshots.restore",
    "http": {
      "method": "POST",
      "path": "/api/memory/snapshots/restore"
    },
    "status": 200,
    "body": {
      "restored": "sample",
      "restoredReason": "sample",
      "restoredCreatedAt": 0,
      "recordsBefore": 0,
      "recordsAfter": 0,
      "linksAfter": 0,
      "undoSnapshot": "sample",
      "vectorIndex": "updating"
    }
  },
  "memory.vector.rebuild": {
    "methodId": "memory.vector.rebuild",
    "http": {
      "method": "POST",
      "path": "/api/memory/vector/rebuild"
    },
    "status": 200,
    "body": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      }
    }
  },
  "memory.vector.stats": {
    "methodId": "memory.vector.stats",
    "http": {
      "method": "GET",
      "path": "/api/memory/vector"
    },
    "status": 200,
    "body": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      }
    }
  },
  "occasions.acknowledge": {
    "methodId": "occasions.acknowledge",
    "http": {
      "method": "POST",
      "path": "/api/occasions/acknowledge"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "reply": "sample",
      "changed": false
    }
  },
  "occasions.answer": {
    "methodId": "occasions.answer",
    "http": {
      "method": "POST",
      "path": "/api/occasions/answer"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.confirm": {
    "methodId": "occasions.confirm",
    "http": {
      "method": "POST",
      "path": "/api/occasions/confirm"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.conflict.resolve": {
    "methodId": "occasions.conflict.resolve",
    "http": {
      "method": "POST",
      "path": "/api/occasions/conflict/resolve"
    },
    "status": 200,
    "body": {
      "occasionId": "sample",
      "resolved": false,
      "reason": "sample",
      "dates": [
        "sample"
      ],
      "removed": [
        "sample"
      ],
      "disclosure": "sample"
    }
  },
  "occasions.gifts": {
    "methodId": "occasions.gifts",
    "http": {
      "method": "POST",
      "path": "/api/occasions/gifts"
    },
    "status": 200,
    "body": {
      "occasionId": "sample",
      "gifts": [
        {
          "occasionId": "sample",
          "occurrence": "sample",
          "recordedAt": 0,
          "landedOn": "sample",
          "notes": "sample"
        }
      ]
    }
  },
  "occasions.interview.answer": {
    "methodId": "occasions.interview.answer",
    "http": {
      "method": "POST",
      "path": "/api/occasions/interview/answer"
    },
    "status": 200,
    "body": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.interview.get": {
    "methodId": "occasions.interview.get",
    "http": {
      "method": "POST",
      "path": "/api/occasions/interview"
    },
    "status": 200,
    "body": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.interview.record": {
    "methodId": "occasions.interview.record",
    "http": {
      "method": "POST",
      "path": "/api/occasions/interview/record"
    },
    "status": 200,
    "body": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.list": {
    "methodId": "occasions.list",
    "http": {
      "method": "GET",
      "path": "/api/occasions"
    },
    "status": 200,
    "body": {
      "provenance": "classic",
      "subjectAssessment": "not-evaluated",
      "today": "sample",
      "timezone": "sample",
      "occasions": [
        {
          "occasion": {
            "id": "sample",
            "title": "sample",
            "date": {
              "kind": "recurring",
              "year": 0,
              "month": 0,
              "day": 0
            },
            "recurrence": "annual",
            "kind": "gift-giving",
            "person": "sample",
            "selfDeclared": false,
            "subject": "owner",
            "leadDays": 0,
            "mirrored": false,
            "extras": [
              "sample"
            ],
            "lineIndex": 0,
            "text": "sample"
          },
          "nextOccurrence": "sample",
          "daysUntil": 0,
          "leadDays": 0,
          "inLeadWindow": false,
          "answer": "yes",
          "mirrored": false
        }
      ],
      "unparsed": [
        {
          "lineIndex": 0,
          "text": "sample",
          "reason": "sample"
        }
      ],
      "conflicts": [
        {
          "occasionId": "sample",
          "title": "sample",
          "dates": [
            "sample"
          ],
          "lineIndexes": [
            0
          ]
        }
      ]
    }
  },
  "occasions.pending": {
    "methodId": "occasions.pending",
    "http": {
      "method": "GET",
      "path": "/api/occasions/pending"
    },
    "status": 200,
    "body": {
      "provenance": "classic",
      "semanticAssessment": "not-evaluated",
      "open": [
        {
          "occasionId": "sample",
          "title": "sample",
          "person": "sample",
          "kind": "gift-giving",
          "proximity": "approaching",
          "subject": "owner",
          "acknowledged": false
        }
      ],
      "today": "sample",
      "nudge": {
        "id": "sample",
        "raisedAt": 0,
        "subjects": [
          {
            "occasionId": "sample",
            "title": "sample",
            "person": "sample",
            "kind": "gift-giving",
            "proximity": "approaching",
            "subject": "owner",
            "acknowledged": false
          }
        ],
        "message": "sample",
        "answerable": false
      },
      "conflicts": [
        {
          "occasionId": "sample",
          "message": "sample"
        }
      ],
      "acknowledged": [
        {
          "occasionId": "sample",
          "title": "sample",
          "person": "sample",
          "kind": "gift-giving",
          "proximity": "approaching",
          "subject": "owner",
          "acknowledged": false
        }
      ],
      "interviews": [
        {
          "interviewId": "sample",
          "occasionId": "sample",
          "occurrence": "sample",
          "steps": [
            {
              "id": "sample",
              "prompt": "sample",
              "opensFrom": "sample"
            }
          ],
          "nextStep": {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          },
          "complete": false,
          "landedOn": "sample"
        }
      ]
    }
  },
  "occasions.plans.confirm": {
    "methodId": "occasions.plans.confirm",
    "http": {
      "method": "POST",
      "path": "/api/occasions/plans/confirm"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.plans.list": {
    "methodId": "occasions.plans.list",
    "http": {
      "method": "GET",
      "path": "/api/occasions/plans"
    },
    "status": 200,
    "body": {
      "today": "sample",
      "plans": [
        {
          "id": "sample",
          "title": "sample",
          "from": "sample",
          "to": "sample",
          "away": false,
          "destination": "sample",
          "extras": [
            "sample"
          ],
          "lineIndex": 0,
          "text": "sample"
        }
      ],
      "unparsed": [
        {
          "lineIndex": 0,
          "text": "sample",
          "reason": "sample"
        }
      ],
      "awayNow": {
        "id": "sample",
        "title": "sample",
        "from": "sample",
        "to": "sample",
        "away": false,
        "destination": "sample",
        "extras": [
          "sample"
        ],
        "lineIndex": 0,
        "text": "sample"
      }
    }
  },
  "occasions.plans.propose": {
    "methodId": "occasions.plans.propose",
    "http": {
      "method": "POST",
      "path": "/api/occasions/plans/propose"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "line": "sample",
      "confirmation": "sample",
      "needsKind": false,
      "conflictsWith": [
        "sample"
      ],
      "occasionId": "sample"
    }
  },
  "occasions.plans.remove": {
    "methodId": "occasions.plans.remove",
    "http": {
      "method": "POST",
      "path": "/api/occasions/plans/remove"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.plans.update": {
    "methodId": "occasions.plans.update",
    "http": {
      "method": "POST",
      "path": "/api/occasions/plans/update"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "written": false,
      "proposal": {
        "ok": false,
        "reason": "sample",
        "line": "sample",
        "replaces": "sample",
        "confirmation": "sample",
        "unchanged": false
      }
    }
  },
  "occasions.propose": {
    "methodId": "occasions.propose",
    "http": {
      "method": "POST",
      "path": "/api/occasions/propose"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "line": "sample",
      "confirmation": "sample",
      "needsKind": false,
      "conflictsWith": [
        "sample"
      ],
      "occasionId": "sample"
    }
  },
  "occasions.remove": {
    "methodId": "occasions.remove",
    "http": {
      "method": "POST",
      "path": "/api/occasions/remove"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.state": {
    "methodId": "occasions.state",
    "http": {
      "method": "GET",
      "path": "/api/occasions/state"
    },
    "status": 200,
    "body": {
      "path": "sample",
      "acknowledgements": 0,
      "giftRecords": 0,
      "openItems": 0,
      "interviews": 0,
      "mirrors": 0,
      "attributions": 0,
      "lastSweep": {
        "sweptAt": 0,
        "expiredAcknowledgements": 0,
        "orphanedRecords": 0,
        "expiredOpenItems": 0,
        "agedGiftRecords": 0,
        "droppedInterviews": 0,
        "staleMirrors": 0
      },
      "corruption": "sample"
    }
  },
  "occasions.sweep": {
    "methodId": "occasions.sweep",
    "http": {
      "method": "POST",
      "path": "/api/occasions/sweep"
    },
    "status": 200,
    "body": {
      "provenance": "classic",
      "semanticAssessment": "not-evaluated",
      "ranAt": 0,
      "today": "sample",
      "hold": "sample",
      "nudge": {
        "id": "sample",
        "raisedAt": 0,
        "subjects": [
          {
            "occasionId": "sample",
            "title": "sample",
            "person": "sample",
            "kind": "gift-giving",
            "proximity": "approaching",
            "subject": "owner",
            "acknowledged": false
          }
        ],
        "message": "sample",
        "answerable": false
      },
      "conflictMessages": [
        "sample"
      ],
      "resumedInterviews": [
        "sample"
      ],
      "delivered": false,
      "deliveryChannel": "sample",
      "deliveryId": "sample",
      "deliveries": [
        {
          "channel": "sample",
          "delivered": false,
          "deliveryId": "sample",
          "failure": "sample"
        }
      ],
      "mirrored": 0,
      "housekeeping": {
        "sweptAt": 0,
        "expiredAcknowledgements": 0,
        "orphanedRecords": 0,
        "expiredOpenItems": 0,
        "agedGiftRecords": 0,
        "droppedInterviews": 0,
        "staleMirrors": 0
      }
    }
  },
  "occasions.update": {
    "methodId": "occasions.update",
    "http": {
      "method": "POST",
      "path": "/api/occasions/update"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "written": false,
      "proposal": {
        "ok": false,
        "reason": "sample",
        "line": "sample",
        "replaces": "sample",
        "confirmation": "sample",
        "unchanged": false
      }
    }
  },
  "pairing.handoff.complete": {
    "methodId": "pairing.handoff.complete",
    "http": null,
    "status": 200,
    "body": {
      "results": [
        {
          "kind": "sample",
          "status": "sample",
          "detail": "sample"
        }
      ]
    }
  },
  "pairing.handoff.create": {
    "methodId": "pairing.handoff.create",
    "http": null,
    "status": 200,
    "body": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      },
      "offers": [
        {
          "kind": "sample",
          "available": false,
          "vapidPublicKey": "sample"
        }
      ],
      "fragment": "sample",
      "deepLink": "sample",
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.outsideAgent.issue": {
    "methodId": "pairing.outsideAgent.issue",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "token": "sample",
      "name": "sample"
    }
  },
  "pairing.posture.get": {
    "methodId": "pairing.posture.get",
    "http": null,
    "status": 200,
    "body": {
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.serve.network": {
    "methodId": "pairing.serve.network",
    "http": null,
    "status": 200,
    "body": {
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.tokens.create": {
    "methodId": "pairing.tokens.create",
    "http": null,
    "status": 200,
    "body": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      }
    }
  },
  "pairing.tokens.delete": {
    "methodId": "pairing.tokens.delete",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "revoked": false,
      "alsoRevoked": [
        "sample"
      ]
    }
  },
  "pairing.tokens.list": {
    "methodId": "pairing.tokens.list",
    "http": null,
    "status": 200,
    "body": {
      "tokens": [
        {
          "id": "sample",
          "name": "sample",
          "createdAt": 0,
          "lastSeenAt": 0,
          "mintedBy": "sample",
          "client": "agent",
          "scopes": [
            "sample"
          ],
          "origin": "owner-pairing",
          "waitingForFirstUse": false
        }
      ],
      "legacySharedRevoked": false
    }
  },
  "pairing.tokens.migrate": {
    "methodId": "pairing.tokens.migrate",
    "http": null,
    "status": 200,
    "body": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      }
    }
  },
  "pairing.tokens.rename": {
    "methodId": "pairing.tokens.rename",
    "http": null,
    "status": 200,
    "body": {
      "id": "sample",
      "renamed": false
    }
  },
  "pairing.tokens.revokeShared": {
    "methodId": "pairing.tokens.revokeShared",
    "http": null,
    "status": 200,
    "body": {
      "legacySharedRevoked": false
    }
  },
  "panels.list": {
    "methodId": "panels.list",
    "http": {
      "method": "GET",
      "path": "/api/panels"
    },
    "status": 200,
    "body": {
      "panels": [
        {
          "id": "sample",
          "name": "sample",
          "category": "sample",
          "description": "sample",
          "open": false
        }
      ]
    }
  },
  "panels.open": {
    "methodId": "panels.open",
    "http": {
      "method": "POST",
      "path": "/api/panels/open"
    },
    "status": 200,
    "body": {
      "opened": false,
      "id": "sample",
      "pane": "top"
    }
  },
  "payments.budget.status": {
    "methodId": "payments.budget.status",
    "http": {
      "method": "GET",
      "path": "/api/payments/budget"
    },
    "status": 200,
    "body": {
      "enabled": false,
      "dayKey": "sample",
      "timezone": "sample",
      "currency": "sample",
      "item": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "overage": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "tolerance": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "earlierSpend": [
        {
          "currency": "sample",
          "item": 0,
          "overage": 0,
          "tolerance": 0
        }
      ],
      "reservationCount": 0,
      "isPaymentsLeader": false,
      "stopped": {
        "store": "sample",
        "reason": "sample",
        "path": "sample",
        "message": "sample"
      }
    }
  },
  "payments.cards.create": {
    "methodId": "payments.cards.create",
    "http": {
      "method": "POST",
      "path": "/api/payments/cards"
    },
    "status": 200,
    "body": {
      "card": {
        "id": "sample",
        "label": "sample",
        "brand": "sample",
        "last4": "sample",
        "kind": "virtual",
        "expiryMonth": 0,
        "expiryYear": 0,
        "issuerCapMinorUnits": 0,
        "addedAt": "sample",
        "materialComplete": false
      }
    }
  },
  "payments.cards.delete": {
    "methodId": "payments.cards.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/payments/cards/{id}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "deleted": false,
      "secretsCleared": 0
    }
  },
  "payments.cards.list": {
    "methodId": "payments.cards.list",
    "http": {
      "method": "GET",
      "path": "/api/payments/cards"
    },
    "status": 200,
    "body": {
      "cards": [
        {
          "id": "sample",
          "label": "sample",
          "brand": "sample",
          "last4": "sample",
          "kind": "virtual",
          "expiryMonth": 0,
          "expiryYear": 0,
          "issuerCapMinorUnits": 0,
          "addedAt": "sample",
          "materialComplete": false
        }
      ],
      "defaultCardId": "sample"
    }
  },
  "payments.checkout.approve": {
    "methodId": "payments.checkout.approve",
    "http": {
      "method": "POST",
      "path": "/api/payments/checkout/approve"
    },
    "status": 200,
    "body": {
      "approved": false,
      "action": "sample",
      "merchantDomain": "sample",
      "item": "sample",
      "amount": "sample",
      "currency": "sample",
      "expiresAt": "sample"
    }
  },
  "payments.checkout.begin": {
    "methodId": "payments.checkout.begin",
    "http": {
      "method": "POST",
      "path": "/api/payments/checkout/begin"
    },
    "status": 200,
    "body": {
      "outcome": "sample",
      "purchaseId": "sample",
      "reason": "sample",
      "merchantOrderId": "sample",
      "totalMinorUnits": 0,
      "currency": "sample",
      "shippingTierUsed": "sample",
      "steppedDown": false,
      "challengeStep": "sample"
    }
  },
  "payments.purchase.approve": {
    "methodId": "payments.purchase.approve",
    "http": {
      "method": "POST",
      "path": "/api/payments/purchase/approve"
    },
    "status": 200,
    "body": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.cancel": {
    "methodId": "payments.purchase.cancel",
    "http": {
      "method": "POST",
      "path": "/api/payments/purchase/cancel"
    },
    "status": 200,
    "body": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.deny": {
    "methodId": "payments.purchase.deny",
    "http": {
      "method": "POST",
      "path": "/api/payments/purchase/deny"
    },
    "status": 200,
    "body": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.reconcile": {
    "methodId": "payments.purchase.reconcile",
    "http": {
      "method": "POST",
      "path": "/api/payments/purchase/reconcile"
    },
    "status": 200,
    "body": {
      "purchaseId": "sample",
      "operationId": "sample",
      "state": "accepted",
      "phase": "deciding",
      "createdAtMs": 0,
      "updatedAtMs": 0,
      "outcome": "sample",
      "totalMinorUnits": 0,
      "currency": "AAA",
      "reason": "sample",
      "challengeStep": "sample",
      "exceeded": {
        "limit": "daily-item-budget",
        "setting": "sample",
        "availableMinorUnits": 0,
        "neededMinorUnits": 0,
        "excessMinorUnits": 0,
        "unset": false
      }
    }
  },
  "payments.purchase.securityCode": {
    "methodId": "payments.purchase.securityCode",
    "http": {
      "method": "POST",
      "path": "/api/payments/purchase/security-code"
    },
    "status": 200,
    "body": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": true
    }
  },
  "payments.purchase.status": {
    "methodId": "payments.purchase.status",
    "http": {
      "method": "GET",
      "path": "/api/payments/purchase/status"
    },
    "status": 200,
    "body": {
      "windows": [
        {
          "purchaseId": "sample",
          "windowId": "sample",
          "kind": "approval",
          "notice": "sample",
          "deadlineMs": 0
        }
      ],
      "operations": [
        {
          "purchaseId": "sample",
          "operationId": "sample",
          "state": "accepted",
          "phase": "deciding",
          "createdAtMs": 0,
          "updatedAtMs": 0,
          "outcome": "sample",
          "totalMinorUnits": 0,
          "currency": "AAA",
          "reason": "sample",
          "challengeStep": "sample",
          "exceeded": {
            "limit": "daily-item-budget",
            "setting": "sample",
            "availableMinorUnits": 0,
            "neededMinorUnits": 0,
            "excessMinorUnits": 0,
            "unset": false
          }
        }
      ],
      "unreadable": [
        {
          "purchaseId": "sample",
          "reason": "sample"
        }
      ],
      "securityCodes": [
        {
          "purchaseId": "sample",
          "windowId": "sample",
          "merchantDomain": "sample",
          "cardLast4": "sample",
          "deadlineMs": 0
        }
      ],
      "stopped": {
        "store": "sample",
        "reason": "sample",
        "path": "sample",
        "message": "sample"
      }
    }
  },
  "payments.purchases.list": {
    "methodId": "payments.purchases.list",
    "http": {
      "method": "GET",
      "path": "/api/payments/purchases"
    },
    "status": 200,
    "body": {
      "purchases": [
        {
          "purchaseId": "sample",
          "atUtc": "sample",
          "dayKey": "sample",
          "timezone": "sample",
          "merchantDomain": "sample",
          "item": "sample",
          "currency": "sample",
          "itemMinorUnits": 0,
          "taxMinorUnits": 0,
          "feesMinorUnits": 0,
          "shippingMinorUnits": 0,
          "totalMinorUnits": 0,
          "requestedMaximumMinorUnits": 0,
          "shippingTierRequested": "sample",
          "shippingTierUsed": "sample",
          "steppedDown": false,
          "itemPoolDraw": 0,
          "overagePoolDraw": 0,
          "tolerancePoolDraw": 0,
          "cardLast4": "sample",
          "windowKind": "sample",
          "windowOutcome": "sample",
          "answeredBy": "sample",
          "outcome": "sample",
          "refusalReason": "sample",
          "merchantOrderId": "sample",
          "refundedAt": "sample",
          "merchantRecognised": false,
          "merchantQualifier": "sample",
          "merchantDiscovered": false,
          "standingAuthorizationId": "sample"
        }
      ],
      "total": 0,
      "reconciliations": [
        {
          "purchaseId": "sample",
          "operationId": "sample",
          "outcome": "purchased",
          "principalId": "sample",
          "atMs": 0,
          "merchantDomain": "sample",
          "totalMinorUnits": 0,
          "currency": "sample"
        }
      ]
    }
  },
  "payments.standing.create": {
    "methodId": "payments.standing.create",
    "http": {
      "method": "POST",
      "path": "/api/payments/standing"
    },
    "status": 200,
    "body": {
      "created": false,
      "authorization": {
        "id": "sample",
        "item": "sample",
        "merchants": [
          "sample"
        ],
        "currency": "sample",
        "maxPerPurchaseMinorUnits": 0,
        "maxPerPeriodMinorUnits": 0,
        "periodDays": 0,
        "spentMinorUnits": 0,
        "leftMinorUnits": 0,
        "createdAt": "sample",
        "expiresAt": "sample",
        "live": false,
        "summary": "sample"
      }
    }
  },
  "payments.standing.delete": {
    "methodId": "payments.standing.delete",
    "http": {
      "method": "POST",
      "path": "/api/payments/standing/delete"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "deleted": false
    }
  },
  "payments.standing.list": {
    "methodId": "payments.standing.list",
    "http": {
      "method": "GET",
      "path": "/api/payments/standing"
    },
    "status": 200,
    "body": {
      "authorizations": [
        {
          "id": "sample",
          "item": "sample",
          "merchants": [
            "sample"
          ],
          "currency": "sample",
          "maxPerPurchaseMinorUnits": 0,
          "maxPerPeriodMinorUnits": 0,
          "periodDays": 0,
          "spentMinorUnits": 0,
          "leftMinorUnits": 0,
          "createdAt": "sample",
          "expiresAt": "sample",
          "live": false,
          "summary": "sample"
        }
      ]
    }
  },
  "permissions.audit.post": {
    "methodId": "permissions.audit.post",
    "http": null,
    "status": 200,
    "body": {
      "recorded": 0,
      "refused": 0
    }
  },
  "permissions.rules.delete": {
    "methodId": "permissions.rules.delete",
    "http": null,
    "status": 200,
    "body": {
      "deleted": false
    }
  },
  "permissions.rules.list": {
    "methodId": "permissions.rules.list",
    "http": null,
    "status": 200,
    "body": {
      "rules": [
        {
          "id": "sample",
          "effect": "allow",
          "tier": "exact",
          "tool": "sample",
          "description": "sample",
          "createdAt": 0,
          "project": "sample",
          "carried": "sample",
          "madeIn": "sample"
        }
      ]
    }
  },
  "principals.create": {
    "methodId": "principals.create",
    "http": {
      "method": "POST",
      "path": "/api/principals"
    },
    "status": 200,
    "body": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "principals.delete": {
    "methodId": "principals.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/principals/{principalId}"
    },
    "status": 200,
    "body": {
      "principalId": "sample",
      "deleted": false
    }
  },
  "principals.get": {
    "methodId": "principals.get",
    "http": {
      "method": "GET",
      "path": "/api/principals/{principalId}"
    },
    "status": 200,
    "body": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "principals.list": {
    "methodId": "principals.list",
    "http": {
      "method": "GET",
      "path": "/api/principals"
    },
    "status": 200,
    "body": {
      "principals": [
        {
          "id": "sample",
          "name": "sample",
          "kind": "user",
          "identities": [
            {
              "channel": "sample",
              "value": "sample"
            }
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "principals.resolve": {
    "methodId": "principals.resolve",
    "http": {
      "method": "POST",
      "path": "/api/principals/resolve"
    },
    "status": 200,
    "body": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "known": false
    }
  },
  "principals.update": {
    "methodId": "principals.update",
    "http": {
      "method": "POST",
      "path": "/api/principals/{principalId}/update"
    },
    "status": 200,
    "body": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "profile.append": {
    "methodId": "profile.append",
    "http": {
      "method": "POST",
      "path": "/api/profile/append"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.forget": {
    "methodId": "profile.forget",
    "http": {
      "method": "POST",
      "path": "/api/profile/forget"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.get": {
    "methodId": "profile.get",
    "http": {
      "method": "GET",
      "path": "/api/profile/fields/{fieldId}"
    },
    "status": 200,
    "body": {
      "fieldId": "sample",
      "present": false,
      "field": {
        "fieldId": "sample",
        "label": "sample",
        "value": "sample",
        "valid": false,
        "section": "sample",
        "invalidReason": "sample",
        "provenance": {
          "surface": "sample",
          "date": "sample",
          "said": "sample",
          "origin": "owner-direct",
          "source": {
            "goal": "sample",
            "criteria": [
              "sample"
            ]
          }
        }
      },
      "disclosure": "sample"
    }
  },
  "profile.person": {
    "methodId": "profile.person",
    "http": {
      "method": "POST",
      "path": "/api/profile/person"
    },
    "status": 200,
    "body": {
      "name": "sample",
      "lines": [
        {
          "lineIndex": 0,
          "section": "sample",
          "text": "sample",
          "provenance": {
            "surface": "sample",
            "date": "sample",
            "said": "sample",
            "origin": "owner-direct",
            "source": {
              "goal": "sample",
              "criteria": [
                "sample"
              ]
            }
          }
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.provenance": {
    "methodId": "profile.provenance",
    "http": {
      "method": "GET",
      "path": "/api/profile/fields/{fieldId}/provenance"
    },
    "status": 200,
    "body": {
      "fieldId": "sample",
      "present": false,
      "handEdited": false,
      "provenance": {
        "surface": "sample",
        "date": "sample",
        "said": "sample",
        "origin": "owner-direct",
        "source": {
          "goal": "sample",
          "criteria": [
            "sample"
          ]
        }
      },
      "superseded": [
        {
          "lineIndex": 0,
          "fieldId": "sample",
          "section": "sample",
          "text": "sample",
          "value": "sample",
          "supersededOn": "sample",
          "previousLine": "sample",
          "provenance": {
            "surface": "sample",
            "date": "sample",
            "said": "sample",
            "origin": "owner-direct",
            "source": {
              "goal": "sample",
              "criteria": [
                "sample"
              ]
            }
          }
        }
      ]
    }
  },
  "profile.read": {
    "methodId": "profile.read",
    "http": {
      "method": "GET",
      "path": "/api/profile"
    },
    "status": 200,
    "body": {
      "state": {
        "kind": "sample",
        "path": "sample",
        "exists": false,
        "lineCount": 0,
        "fieldCount": 0,
        "proseLineCount": 0,
        "sections": [
          "sample"
        ],
        "invalidFields": [
          {
            "fieldId": "sample",
            "reason": "sample"
          }
        ],
        "reason": "sample"
      },
      "sections": [
        {
          "heading": "sample",
          "tier": "sample",
          "fields": [
            {
              "fieldId": "sample",
              "label": "sample",
              "value": "sample",
              "valid": false,
              "invalidReason": "sample",
              "provenance": {
                "surface": "sample",
                "date": "sample",
                "said": "sample",
                "origin": "owner-direct",
                "source": {
                  "goal": "sample",
                  "criteria": [
                    "sample"
                  ]
                }
              }
            }
          ],
          "prose": [
            {
              "lineIndex": 0,
              "section": "sample",
              "text": "sample",
              "provenance": {
                "surface": "sample",
                "date": "sample",
                "said": "sample",
                "origin": "owner-direct",
                "source": {
                  "goal": "sample",
                  "criteria": [
                    "sample"
                  ]
                }
              }
            }
          ]
        }
      ]
    }
  },
  "profile.set": {
    "methodId": "profile.set",
    "http": {
      "method": "POST",
      "path": "/api/profile/set"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.status": {
    "methodId": "profile.status",
    "http": {
      "method": "GET",
      "path": "/api/profile/status"
    },
    "status": 200,
    "body": {
      "kind": "sample",
      "path": "sample",
      "exists": false,
      "lineCount": 0,
      "fieldCount": 0,
      "proseLineCount": 0,
      "sections": [
        "sample"
      ],
      "invalidFields": [
        {
          "fieldId": "sample",
          "reason": "sample"
        }
      ],
      "reason": "sample"
    }
  },
  "profile.undo": {
    "methodId": "profile.undo",
    "http": {
      "method": "POST",
      "path": "/api/profile/undo"
    },
    "status": 200,
    "body": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "context.windows.learned.post": {
    "methodId": "context.windows.learned.post",
    "http": null,
    "status": 200,
    "body": {
      "kept": false
    }
  },
  "harnesses.auth.cancel": {
    "methodId": "harnesses.auth.cancel",
    "http": null,
    "status": 200,
    "body": {
      "cancelled": false
    }
  },
  "harnesses.auth.logout": {
    "methodId": "harnesses.auth.logout",
    "http": null,
    "status": 200,
    "body": {
      "ok": false,
      "message": "sample"
    }
  },
  "harnesses.auth.start": {
    "methodId": "harnesses.auth.start",
    "http": null,
    "status": 200,
    "body": {
      "flowId": "sample",
      "harnessId": "claude-code",
      "profileId": "sample",
      "methodId": "sample",
      "phase": "idle",
      "authorizationUrl": "sample",
      "acceptsCode": false,
      "message": "sample",
      "expiresAt": "sample"
    }
  },
  "harnesses.auth.status": {
    "methodId": "harnesses.auth.status",
    "http": null,
    "status": 200,
    "body": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "loggedIn": false,
      "available": false,
      "binaryPath": "sample",
      "account": {
        "email": "sample",
        "subscriptionType": "sample",
        "planLabel": "sample",
        "tokenSource": "sample",
        "apiKeySource": "sample"
      },
      "authMethods": [
        {
          "id": "sample",
          "name": "sample",
          "description": "sample"
        }
      ],
      "activeFlow": {
        "flowId": "sample",
        "harnessId": "claude-code",
        "profileId": "sample",
        "methodId": "sample",
        "phase": "idle",
        "authorizationUrl": "sample",
        "acceptsCode": false,
        "message": "sample",
        "expiresAt": "sample"
      },
      "message": "sample"
    }
  },
  "harnesses.auth.submitCode": {
    "methodId": "harnesses.auth.submitCode",
    "http": null,
    "status": 200,
    "body": {
      "flowId": "sample",
      "harnessId": "claude-code",
      "profileId": "sample",
      "methodId": "sample",
      "phase": "idle",
      "authorizationUrl": "sample",
      "acceptsCode": false,
      "message": "sample",
      "expiresAt": "sample"
    }
  },
  "harnesses.models": {
    "methodId": "harnesses.models",
    "http": null,
    "status": 200,
    "body": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "models": [
        {
          "id": "sample",
          "resolvedModel": "sample",
          "name": "sample",
          "description": "sample",
          "isDefault": false,
          "effortLevels": [
            "sample"
          ],
          "defaultEffort": "sample"
        }
      ]
    }
  },
  "harnesses.usage": {
    "methodId": "harnesses.usage",
    "http": null,
    "status": 200,
    "body": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "checkedAt": "sample",
      "windows": [
        {
          "id": "sample",
          "kind": "session",
          "label": "sample",
          "usedPercent": 0,
          "resetsAt": "sample",
          "windowDurationMins": 0
        }
      ],
      "unavailableReason": "unsupported",
      "message": "sample"
    }
  },
  "models.current.get": {
    "methodId": "models.current.get",
    "http": {
      "method": "GET",
      "path": "/api/models/current"
    },
    "status": 200,
    "body": {
      "model": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "configured": false,
      "configuredVia": "env",
      "routes": [
        {
          "route": "api-key",
          "label": "sample",
          "configured": false,
          "usable": false,
          "freshness": "healthy",
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "secretKeys": [
            "sample"
          ],
          "serviceNames": [
            "sample"
          ],
          "providerId": "sample",
          "repairHints": [
            "sample"
          ]
        }
      ],
      "effort": "sample"
    }
  },
  "models.current.set": {
    "methodId": "models.current.set",
    "http": {
      "method": "PATCH",
      "path": "/api/models/current"
    },
    "status": 200,
    "body": {
      "model": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "configured": false,
      "configuredVia": "env",
      "routes": [
        {
          "route": "api-key",
          "label": "sample",
          "configured": false,
          "usable": false,
          "freshness": "healthy",
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "secretKeys": [
            "sample"
          ],
          "serviceNames": [
            "sample"
          ],
          "providerId": "sample",
          "repairHints": [
            "sample"
          ]
        }
      ],
      "effort": "sample",
      "persisted": false
    }
  },
  "models.list": {
    "methodId": "models.list",
    "http": {
      "method": "GET",
      "path": "/api/models"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "configured": false,
          "configuredVia": "env",
          "envVars": [
            "sample"
          ],
          "routes": [
            {
              "route": "api-key",
              "label": "sample",
              "configured": false,
              "usable": false,
              "freshness": "healthy",
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "secretKeys": [
                "sample"
              ],
              "serviceNames": [
                "sample"
              ],
              "providerId": "sample",
              "repairHints": [
                "sample"
              ]
            }
          ],
          "models": [
            {
              "id": "sample",
              "registryKey": "sample",
              "provider": "sample",
              "label": "sample",
              "contextWindow": 0,
              "reasoningOptions": {
                "levels": [
                  "sample"
                ],
                "source": "catalog",
                "effectiveByRequested": {}
              },
              "textWork": "text",
              "priceTier": "free",
              "recommended": "sample"
            }
          ],
          "modelList": {
            "source": "live",
            "listedAt": 0,
            "error": "sample"
          }
        }
      ],
      "currentModel": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "pinned": [
        "sample"
      ],
      "recent": [
        "sample"
      ],
      "secretsResolutionSkipped": false
    }
  },
  "models.refresh": {
    "methodId": "models.refresh",
    "http": {
      "method": "POST",
      "path": "/api/models/refresh"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "providerId": "sample",
          "label": "sample",
          "models": 0,
          "source": "live",
          "added": [
            "sample"
          ],
          "removed": [
            "sample"
          ],
          "listedAt": 0,
          "error": "sample",
          "notAsked": false
        }
      ]
    }
  },
  "providers.apiKey.set": {
    "methodId": "providers.apiKey.set",
    "http": null,
    "status": 200,
    "body": {
      "provider": "sample",
      "keyName": "sample",
      "scope": "sample",
      "signedIn": false
    }
  },
  "providers.get": {
    "methodId": "providers.get",
    "http": {
      "method": "GET",
      "path": "/api/providers/{providerId}"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "active": false,
      "modelCount": 0,
      "runtime": {
        "auth": {
          "mode": "api-key",
          "configured": false,
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "routes": [
            {
              "route": "sample",
              "label": "sample",
              "configured": false,
              "usable": false,
              "freshness": "sample",
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "secretKeys": [
                "sample"
              ],
              "serviceNames": [
                "sample"
              ],
              "providerId": "sample",
              "repairHints": [
                "sample"
              ]
            }
          ]
        },
        "models": {
          "defaultModel": "sample",
          "models": [
            "sample"
          ],
          "embeddingModel": "sample",
          "embeddingDimensions": 0,
          "aliases": [
            "sample"
          ],
          "suppressedModelRegistryKeys": [
            "sample"
          ]
        },
        "usage": {
          "streaming": false,
          "toolCalling": false,
          "parallelTools": false,
          "promptCaching": false,
          "cost": {
            "source": "catalog",
            "currency": "sample",
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "detail": "sample"
          },
          "notes": [
            "sample"
          ]
        },
        "policy": {
          "local": false,
          "dataRetention": "sample",
          "streamProtocol": "sample",
          "reasoningMode": "sample",
          "supportedReasoningEfforts": [
            "sample"
          ],
          "cacheStrategy": "sample",
          "notes": [
            "sample"
          ]
        },
        "notes": [
          "sample"
        ]
      },
      "models": [
        {
          "id": "sample",
          "registryKey": "sample",
          "displayName": "sample",
          "selectable": false,
          "contextWindow": 0,
          "family": "Claude",
          "tier": "sample",
          "qualityTier": "S",
          "pricing": {
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "currency": "USD",
            "source": "user",
            "asOf": "sample"
          }
        }
      ]
    }
  },
  "providers.list": {
    "methodId": "providers.list",
    "http": {
      "method": "GET",
      "path": "/api/providers"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "providerId": "sample",
          "active": false,
          "modelCount": 0,
          "runtime": {
            "auth": {
              "mode": "api-key",
              "configured": false,
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "routes": [
                {
                  "route": "sample",
                  "label": "sample",
                  "configured": false,
                  "usable": false,
                  "freshness": "sample",
                  "detail": "sample",
                  "envVars": [
                    "sample"
                  ],
                  "secretKeys": [
                    "sample"
                  ],
                  "serviceNames": [
                    "sample"
                  ],
                  "providerId": "sample",
                  "repairHints": [
                    "sample"
                  ]
                }
              ]
            },
            "models": {
              "defaultModel": "sample",
              "models": [
                "sample"
              ],
              "embeddingModel": "sample",
              "embeddingDimensions": 0,
              "aliases": [
                "sample"
              ],
              "suppressedModelRegistryKeys": [
                "sample"
              ]
            },
            "usage": {
              "streaming": false,
              "toolCalling": false,
              "parallelTools": false,
              "promptCaching": false,
              "cost": {
                "source": "catalog",
                "currency": "sample",
                "inputPerMillionTokens": 0,
                "outputPerMillionTokens": 0,
                "detail": "sample"
              },
              "notes": [
                "sample"
              ]
            },
            "policy": {
              "local": false,
              "dataRetention": "sample",
              "streamProtocol": "sample",
              "reasoningMode": "sample",
              "supportedReasoningEfforts": [
                "sample"
              ],
              "cacheStrategy": "sample",
              "notes": [
                "sample"
              ]
            },
            "notes": [
              "sample"
            ]
          },
          "models": [
            {
              "id": "sample",
              "registryKey": "sample",
              "displayName": "sample",
              "selectable": false,
              "contextWindow": 0,
              "family": "Claude",
              "tier": "sample",
              "qualityTier": "S",
              "pricing": {
                "inputPerMillionTokens": 0,
                "outputPerMillionTokens": 0,
                "currency": "USD",
                "source": "user",
                "asOf": "sample"
              }
            }
          ]
        }
      ]
    }
  },
  "providers.subscription.signIn.begin": {
    "methodId": "providers.subscription.signIn.begin",
    "http": null,
    "status": 200,
    "body": {
      "provider": "sample",
      "authorizationUrl": "sample",
      "finishes": "on-its-own",
      "listenerNote": "sample"
    }
  },
  "providers.subscription.signIn.finish": {
    "methodId": "providers.subscription.signIn.finish",
    "http": null,
    "status": 200,
    "body": {
      "provider": "sample",
      "signedIn": false,
      "tokenType": "sample",
      "expiresAt": 0
    }
  },
  "providers.usage.get": {
    "methodId": "providers.usage.get",
    "http": {
      "method": "GET",
      "path": "/api/providers/{providerId}/usage"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "active": false,
      "currentModelRegistryKey": "sample",
      "pricingSource": "user",
      "pricingAsOf": "sample",
      "models": [
        {
          "id": "sample",
          "registryKey": "sample",
          "displayName": "sample",
          "selectable": false,
          "contextWindow": 0,
          "family": "Claude",
          "tier": "sample",
          "qualityTier": "S",
          "pricing": {
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "currency": "USD",
            "source": "user",
            "asOf": "sample"
          }
        }
      ],
      "usage": {
        "streaming": false,
        "toolCalling": false,
        "parallelTools": false,
        "promptCaching": false,
        "cost": {
          "source": "catalog",
          "currency": "sample",
          "inputPerMillionTokens": 0,
          "outputPerMillionTokens": 0,
          "detail": "sample"
        },
        "notes": [
          "sample"
        ]
      }
    }
  },
  "push.subscriptions.create": {
    "methodId": "push.subscriptions.create",
    "http": null,
    "status": 200,
    "body": {
      "subscription": {
        "id": "sample",
        "principalId": "sample",
        "deviceId": "sample",
        "endpointOrigin": "sample",
        "createdAt": 0,
        "lastDeliveryAt": 0,
        "lastOutcome": "sample",
        "consecutiveFailures": 0
      }
    }
  },
  "push.subscriptions.delete": {
    "methodId": "push.subscriptions.delete",
    "http": null,
    "status": 200,
    "body": {
      "subscriptionId": "sample",
      "deleted": false
    }
  },
  "push.subscriptions.list": {
    "methodId": "push.subscriptions.list",
    "http": null,
    "status": 200,
    "body": {
      "subscriptions": [
        {
          "id": "sample",
          "principalId": "sample",
          "deviceId": "sample",
          "endpointOrigin": "sample",
          "createdAt": 0,
          "lastDeliveryAt": 0,
          "lastOutcome": "sample",
          "consecutiveFailures": 0
        }
      ],
      "lastRemoval": {
        "subscriptionId": "sample",
        "principalId": "sample",
        "endpointOrigin": "sample",
        "reason": "sample",
        "evidence": "sample",
        "removedAt": 0
      }
    }
  },
  "push.subscriptions.reconcile": {
    "methodId": "push.subscriptions.reconcile",
    "http": null,
    "status": 200,
    "body": {
      "subscription": {
        "id": "sample",
        "principalId": "sample",
        "deviceId": "sample",
        "endpointOrigin": "sample",
        "createdAt": 0,
        "lastDeliveryAt": 0,
        "lastOutcome": "sample",
        "consecutiveFailures": 0
      },
      "drift": "sample"
    }
  },
  "push.subscriptions.verify": {
    "methodId": "push.subscriptions.verify",
    "http": null,
    "status": 200,
    "body": {
      "receipt": {
        "subscriptionId": "sample",
        "endpointOrigin": "sample",
        "outcome": "sample",
        "httpStatus": 0,
        "detail": "sample"
      }
    }
  },
  "push.vapid.get": {
    "methodId": "push.vapid.get",
    "http": null,
    "status": 200,
    "body": {
      "publicKey": "sample"
    }
  },
  "quota.fanout.get": {
    "methodId": "quota.fanout.get",
    "http": null,
    "status": 200,
    "body": {
      "provider": "sample",
      "verdict": "likely-exhausts",
      "reason": "sample",
      "evidence": {
        "recentRateLimitCount": 0,
        "activeCooldownMs": 0,
        "observedRemaining": 0,
        "observedLimit": 0,
        "requestedAgents": 0
      }
    }
  },
  "quota.snapshot.get": {
    "methodId": "quota.snapshot.get",
    "http": null,
    "status": 200,
    "body": {
      "provider": "sample",
      "hasSignal": false,
      "observedAt": 0,
      "remaining": 0,
      "limit": 0,
      "resetAt": 0,
      "activeCooldownMs": 0,
      "recentRateLimitCount": 0
    }
  },
  "stepup.challenge.mint": {
    "methodId": "stepup.challenge.mint",
    "http": {
      "method": "POST",
      "path": "/api/stepup/challenge"
    },
    "status": 200,
    "body": {
      "challengeId": "sample",
      "challenge": "sample",
      "expiresAt": 0
    }
  },
  "stepup.credentials.list": {
    "methodId": "stepup.credentials.list",
    "http": {
      "method": "GET",
      "path": "/api/stepup/credentials"
    },
    "status": 200,
    "body": {
      "credentials": [
        {
          "credentialId": "sample",
          "label": "sample",
          "createdAt": 0,
          "signCount": 0
        }
      ]
    }
  },
  "stepup.credentials.register": {
    "methodId": "stepup.credentials.register",
    "http": {
      "method": "POST",
      "path": "/api/stepup/credentials"
    },
    "status": 200,
    "body": {
      "credential": {
        "credentialId": "sample",
        "label": "sample",
        "createdAt": 0,
        "signCount": 0
      }
    }
  },
  "stepup.credentials.remove": {
    "methodId": "stepup.credentials.remove",
    "http": {
      "method": "DELETE",
      "path": "/api/stepup/credentials/{credentialId}"
    },
    "status": 200,
    "body": {
      "credentialId": "sample",
      "removed": false
    }
  },
  "remote.backends.list": {
    "methodId": "remote.backends.list",
    "http": {
      "method": "GET",
      "path": "/api/remote/backends"
    },
    "status": 200,
    "body": {
      "backends": [
        {
          "peerId": "sample",
          "displayName": "sample",
          "backendKind": "docker",
          "backendConfig": {
            "kind": "docker",
            "containerName": "sample",
            "dockerHost": "sample",
            "sshHost": "sample",
            "sshPort": 0,
            "sshUser": "sample",
            "identityRef": "sample",
            "provider": "gcp",
            "credentialRef": "sample",
            "projectId": "sample",
            "location": "sample",
            "instance": "sample",
            "cwd": "sample",
            "allowedCommands": [
              "sample"
            ]
          }
        }
      ],
      "unreadable": [
        {
          "peerId": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "remote.backends.register": {
    "methodId": "remote.backends.register",
    "http": {
      "method": "POST",
      "path": "/api/remote/backends"
    },
    "status": 200,
    "body": {
      "backend": {
        "peerId": "sample",
        "displayName": "sample",
        "backendKind": "docker",
        "backendConfig": {
          "kind": "docker",
          "containerName": "sample",
          "dockerHost": "sample",
          "sshHost": "sample",
          "sshPort": 0,
          "sshUser": "sample",
          "identityRef": "sample",
          "provider": "gcp",
          "credentialRef": "sample",
          "projectId": "sample",
          "location": "sample",
          "instance": "sample",
          "cwd": "sample",
          "allowedCommands": [
            "sample"
          ]
        }
      }
    }
  },
  "remote.backends.remove": {
    "methodId": "remote.backends.remove",
    "http": {
      "method": "DELETE",
      "path": "/api/remote/backends/{peerId}"
    },
    "status": 200,
    "body": {
      "peerId": "sample",
      "removed": false
    }
  },
  "remote.node_host.contract": {
    "methodId": "remote.node_host.contract",
    "http": {
      "method": "GET",
      "path": "/api/remote/node-host/contract"
    },
    "status": 200,
    "body": {
      "contract": {
        "schemaVersion": 0,
        "transport": "sample",
        "basePath": "sample",
        "peerKinds": [
          "node"
        ],
        "workTypes": [
          "invoke"
        ],
        "scopes": [
          "sample"
        ],
        "recommendedHeartbeatMs": 0,
        "recommendedWorkPullMs": 0,
        "endpoints": [
          {
            "id": "sample",
            "method": "GET",
            "path": "sample",
            "auth": "none",
            "description": "sample",
            "requiredScope": "sample",
            "inputSchema": {},
            "outputSchema": {}
          }
        ],
        "workCompletionStatuses": [
          "queued"
        ],
        "metadata": {}
      }
    }
  },
  "remote.pair.requests.approve": {
    "methodId": "remote.pair.requests.approve",
    "http": {
      "method": "POST",
      "path": "/api/remote/pair/requests/{requestId}/approve"
    },
    "status": 200,
    "body": {
      "request": {
        "id": "sample",
        "peerKind": "node",
        "requestedId": "sample",
        "label": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "requestedBy": "remote",
        "status": "pending",
        "challengePreview": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "approvedAt": 0,
        "verifiedAt": 0,
        "rejectedAt": 0,
        "expiresAt": 0,
        "peerId": "sample",
        "remoteAddress": "sample",
        "metadata": {}
      },
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.pair.requests.list": {
    "methodId": "remote.pair.requests.list",
    "http": {
      "method": "GET",
      "path": "/api/remote/pair/requests"
    },
    "status": 200,
    "body": {
      "requests": [
        {
          "id": "sample",
          "peerKind": "node",
          "requestedId": "sample",
          "label": "sample",
          "platform": "sample",
          "deviceFamily": "sample",
          "version": "sample",
          "clientMode": "sample",
          "capabilities": [
            "sample"
          ],
          "commands": [
            "sample"
          ],
          "requestedBy": "remote",
          "status": "pending",
          "challengePreview": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "approvedAt": 0,
          "verifiedAt": 0,
          "rejectedAt": 0,
          "expiresAt": 0,
          "peerId": "sample",
          "remoteAddress": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "remote.pair.requests.reject": {
    "methodId": "remote.pair.requests.reject",
    "http": {
      "method": "POST",
      "path": "/api/remote/pair/requests/{requestId}/reject"
    },
    "status": 200,
    "body": {
      "request": {
        "id": "sample",
        "peerKind": "node",
        "requestedId": "sample",
        "label": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "requestedBy": "remote",
        "status": "pending",
        "challengePreview": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "approvedAt": 0,
        "verifiedAt": 0,
        "rejectedAt": 0,
        "expiresAt": 0,
        "peerId": "sample",
        "remoteAddress": "sample",
        "metadata": {}
      }
    }
  },
  "remote.peers.disconnect": {
    "methodId": "remote.peers.disconnect",
    "http": {
      "method": "POST",
      "path": "/api/remote/peers/{peerId}/disconnect"
    },
    "status": 200,
    "body": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.get": {
    "methodId": "remote.peers.get",
    "http": {
      "method": "GET",
      "path": "/api/remote/peers/{peerId}"
    },
    "status": 200,
    "body": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.invoke": {
    "methodId": "remote.peers.invoke",
    "http": {
      "method": "POST",
      "path": "/api/remote/peers/{peerId}/invoke"
    },
    "status": 200,
    "body": {
      "work": {
        "id": "sample",
        "peerId": "sample",
        "peerKind": "node",
        "type": "invoke",
        "command": "sample",
        "priority": "default",
        "status": "queued",
        "payload": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "queuedBy": "sample",
        "claimedAt": 0,
        "claimTokenId": "sample",
        "leaseExpiresAt": 0,
        "completedAt": 0,
        "timeoutMs": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "automationRunId": "sample",
        "automationJobId": "sample",
        "approvalId": "sample",
        "result": "sample",
        "error": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "metadata": {}
      },
      "backend": {
        "peerId": "sample",
        "backendKind": "docker",
        "exitCode": 0,
        "completed": false,
        "stdout": "sample",
        "stderr": "sample",
        "stdoutBytes": 0,
        "stdoutTruncated": false,
        "stderrTruncated": false
      },
      "completed": false
    }
  },
  "remote.peers.list": {
    "methodId": "remote.peers.list",
    "http": {
      "method": "GET",
      "path": "/api/remote/peers"
    },
    "status": 200,
    "body": {
      "peers": [
        {
          "id": "sample",
          "kind": "node",
          "label": "sample",
          "requestedId": "sample",
          "platform": "sample",
          "deviceFamily": "sample",
          "version": "sample",
          "clientMode": "sample",
          "capabilities": [
            "sample"
          ],
          "commands": [
            "sample"
          ],
          "permissions": {},
          "status": "paired",
          "pairedAt": 0,
          "verifiedAt": 0,
          "lastSeenAt": 0,
          "lastConnectedAt": 0,
          "lastDisconnectedAt": 0,
          "lastRemoteAddress": "sample",
          "activeTokenId": "sample",
          "tokens": [
            {
              "id": "sample",
              "label": "sample",
              "scopes": [
                "sample"
              ],
              "issuedAt": 0,
              "lastUsedAt": 0,
              "rotatedAt": 0,
              "revokedAt": 0,
              "fingerprint": "sample"
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "remote.peers.token.revoke": {
    "methodId": "remote.peers.token.revoke",
    "http": {
      "method": "POST",
      "path": "/api/remote/peers/{peerId}/token/revoke"
    },
    "status": 200,
    "body": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.token.rotate": {
    "methodId": "remote.peers.token.rotate",
    "http": {
      "method": "POST",
      "path": "/api/remote/peers/{peerId}/token/rotate"
    },
    "status": 200,
    "body": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      },
      "token": {
        "id": "sample",
        "label": "sample",
        "scopes": [
          "sample"
        ],
        "issuedAt": 0,
        "lastUsedAt": 0,
        "rotatedAt": 0,
        "revokedAt": 0,
        "fingerprint": "sample",
        "value": "sample"
      }
    }
  },
  "remote.snapshot": {
    "methodId": "remote.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/remote"
    },
    "status": 200,
    "body": {
      "daemon": {
        "transportState": "sample",
        "isRunning": false,
        "runningJobCount": 0,
        "lastError": "sample"
      },
      "acp": {
        "transportState": "sample",
        "activeConnectionIds": [
          "sample"
        ],
        "totalSpawned": 0,
        "totalFailed": 0,
        "lastError": "sample"
      },
      "registry": {
        "pools": 0,
        "contracts": 0,
        "artifacts": 0,
        "poolEntries": [
          {
            "id": "sample",
            "label": "sample",
            "trustClass": "sample",
            "preferredTemplate": "sample",
            "maxRunners": 0,
            "runnerIds": [
              "sample"
            ]
          }
        ],
        "contractEntries": [
          {
            "id": "sample",
            "runnerId": "sample",
            "label": "sample",
            "template": "sample",
            "poolId": "sample",
            "taskId": "sample",
            "sourceTransport": "sample",
            "trustClass": "sample",
            "executionProtocol": "sample",
            "reviewMode": "sample",
            "communicationLane": "sample",
            "transportState": "sample",
            "lastError": "sample"
          }
        ],
        "artifactEntries": [
          {
            "id": "sample",
            "runnerId": "sample",
            "createdAt": 0,
            "status": "sample",
            "summary": "sample",
            "error": "sample"
          }
        ]
      },
      "supervisor": {
        "sessions": 0,
        "degraded": 0,
        "capturedAt": 0,
        "entries": [
          {
            "runnerId": "sample",
            "label": "sample",
            "transportState": "sample",
            "heartbeat": "sample",
            "taskId": "sample"
          }
        ]
      },
      "distributed": {
        "pairRequests": [
          {
            "id": "sample",
            "peerKind": "node",
            "requestedId": "sample",
            "label": "sample",
            "platform": "sample",
            "deviceFamily": "sample",
            "version": "sample",
            "clientMode": "sample",
            "capabilities": [
              "sample"
            ],
            "commands": [
              "sample"
            ],
            "requestedBy": "remote",
            "status": "pending",
            "challengePreview": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "approvedAt": 0,
            "verifiedAt": 0,
            "rejectedAt": 0,
            "expiresAt": 0,
            "peerId": "sample",
            "remoteAddress": "sample",
            "metadata": {}
          }
        ],
        "peers": [
          {
            "id": "sample",
            "kind": "node",
            "label": "sample",
            "requestedId": "sample",
            "platform": "sample",
            "deviceFamily": "sample",
            "version": "sample",
            "clientMode": "sample",
            "capabilities": [
              "sample"
            ],
            "commands": [
              "sample"
            ],
            "permissions": {},
            "status": "paired",
            "pairedAt": 0,
            "verifiedAt": 0,
            "lastSeenAt": 0,
            "lastConnectedAt": 0,
            "lastDisconnectedAt": 0,
            "lastRemoteAddress": "sample",
            "activeTokenId": "sample",
            "tokens": [
              {
                "id": "sample",
                "label": "sample",
                "scopes": [
                  "sample"
                ],
                "issuedAt": 0,
                "lastUsedAt": 0,
                "rotatedAt": 0,
                "revokedAt": 0,
                "fingerprint": "sample"
              }
            ],
            "metadata": {}
          }
        ],
        "work": [
          {
            "id": "sample",
            "peerId": "sample",
            "peerKind": "node",
            "type": "invoke",
            "command": "sample",
            "priority": "default",
            "status": "queued",
            "payload": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "queuedBy": "sample",
            "claimedAt": 0,
            "claimTokenId": "sample",
            "leaseExpiresAt": 0,
            "completedAt": 0,
            "timeoutMs": 0,
            "sessionId": "sample",
            "routeId": "sample",
            "automationRunId": "sample",
            "automationJobId": "sample",
            "approvalId": "sample",
            "result": "sample",
            "error": "sample",
            "telemetry": {
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0
              },
              "llmCallCount": 0,
              "toolCallCount": 0,
              "turnCount": 0,
              "modelId": "sample",
              "providerId": "sample",
              "reasoningSummaryPresent": false,
              "source": "local-agent"
            },
            "metadata": {}
          }
        ],
        "audit": [
          {
            "id": "sample",
            "action": "pair-requested",
            "actor": "sample",
            "peerId": "sample",
            "requestId": "sample",
            "workId": "sample",
            "createdAt": 0,
            "note": "sample",
            "metadata": {}
          }
        ]
      }
    }
  },
  "remote.work.cancel": {
    "methodId": "remote.work.cancel",
    "http": {
      "method": "POST",
      "path": "/api/remote/work/{workId}/cancel"
    },
    "status": 200,
    "body": {
      "work": {
        "id": "sample",
        "peerId": "sample",
        "peerKind": "node",
        "type": "invoke",
        "command": "sample",
        "priority": "default",
        "status": "queued",
        "payload": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "queuedBy": "sample",
        "claimedAt": 0,
        "claimTokenId": "sample",
        "leaseExpiresAt": 0,
        "completedAt": 0,
        "timeoutMs": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "automationRunId": "sample",
        "automationJobId": "sample",
        "approvalId": "sample",
        "result": "sample",
        "error": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "metadata": {}
      }
    }
  },
  "remote.work.list": {
    "methodId": "remote.work.list",
    "http": {
      "method": "GET",
      "path": "/api/remote/work"
    },
    "status": 200,
    "body": {
      "work": [
        {
          "id": "sample",
          "peerId": "sample",
          "peerKind": "node",
          "type": "invoke",
          "command": "sample",
          "priority": "default",
          "status": "queued",
          "payload": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "queuedBy": "sample",
          "claimedAt": 0,
          "claimTokenId": "sample",
          "leaseExpiresAt": 0,
          "completedAt": 0,
          "timeoutMs": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "automationRunId": "sample",
          "automationJobId": "sample",
          "approvalId": "sample",
          "result": "sample",
          "error": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "metadata": {}
        }
      ]
    }
  },
  "secureAddress.get": {
    "methodId": "secureAddress.get",
    "http": null,
    "status": 200,
    "body": {
      "notice": "sample",
      "intro": "sample",
      "choices": [
        {
          "id": "lets-encrypt",
          "title": "sample",
          "does": "sample",
          "needs": "sample",
          "phoneGains": "sample",
          "sends": "sample",
          "caution": "sample"
        }
      ],
      "groupLines": [
        "sample"
      ],
      "node": false,
      "inForce": {
        "on": false,
        "certificate": "local-authority",
        "servedToNetwork": false,
        "serving": false,
        "port": 0,
        "address": "sample",
        "names": [
          "sample"
        ],
        "notAfter": 0,
        "problem": "sample",
        "from": "this-machine",
        "servedSource": "local-authority",
        "reach": "sample"
      },
      "letsEncrypt": {
        "domain": "sample",
        "tokenStored": false,
        "tokenUnreadable": "sample",
        "issuing": false,
        "certificate": {
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "issuedAt": 0
        },
        "lastAttempt": {
          "at": 0,
          "ok": false,
          "words": "sample"
        },
        "addressProblem": "sample",
        "routerCheck": {
          "name": "sample",
          "ok": false,
          "words": "sample"
        },
        "addressRecords": {}
      },
      "ownFiles": {
        "certFile": "sample",
        "keyFile": "sample",
        "check": {
          "ok": false,
          "problem": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0
        }
      },
      "localAuthority": {
        "made": false,
        "fingerprint": "sample",
        "page": "sample"
      },
      "tailscale": {
        "address": "sample"
      },
      "group": {
        "following": {
          "nodeId": "sample",
          "name": "sample"
        },
        "received": {
          "leadName": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "receivedAt": 0,
          "source": "local-authority"
        },
        "followers": [
          {
            "name": "sample",
            "address": "sample",
            "port": 0,
            "covered": false,
            "needs": "sample"
          }
        ],
        "formerHolders": [
          {
            "name": "sample",
            "at": 0,
            "until": 0,
            "source": "local-authority"
          }
        ]
      },
      "reissue": {
        "title": "sample",
        "line": "sample",
        "available": false
      },
      "replaceAuthority": {
        "title": "sample",
        "line": "sample",
        "question": "sample",
        "available": false
      },
      "serve": {
        "title": "sample",
        "line": "sample",
        "available": false
      }
    }
  },
  "secureAddress.reissue": {
    "methodId": "secureAddress.reissue",
    "http": null,
    "status": 200,
    "body": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.replaceAuthority": {
    "methodId": "secureAddress.replaceAuthority",
    "http": null,
    "status": 200,
    "body": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.serve": {
    "methodId": "secureAddress.serve",
    "http": null,
    "status": 200,
    "body": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.set": {
    "methodId": "secureAddress.set",
    "http": null,
    "status": 200,
    "body": {
      "notice": "sample",
      "intro": "sample",
      "choices": [
        {
          "id": "lets-encrypt",
          "title": "sample",
          "does": "sample",
          "needs": "sample",
          "phoneGains": "sample",
          "sends": "sample",
          "caution": "sample"
        }
      ],
      "groupLines": [
        "sample"
      ],
      "node": false,
      "inForce": {
        "on": false,
        "certificate": "local-authority",
        "servedToNetwork": false,
        "serving": false,
        "port": 0,
        "address": "sample",
        "names": [
          "sample"
        ],
        "notAfter": 0,
        "problem": "sample",
        "from": "this-machine",
        "servedSource": "local-authority",
        "reach": "sample"
      },
      "letsEncrypt": {
        "domain": "sample",
        "tokenStored": false,
        "tokenUnreadable": "sample",
        "issuing": false,
        "certificate": {
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "issuedAt": 0
        },
        "lastAttempt": {
          "at": 0,
          "ok": false,
          "words": "sample"
        },
        "addressProblem": "sample",
        "routerCheck": {
          "name": "sample",
          "ok": false,
          "words": "sample"
        },
        "addressRecords": {}
      },
      "ownFiles": {
        "certFile": "sample",
        "keyFile": "sample",
        "check": {
          "ok": false,
          "problem": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0
        }
      },
      "localAuthority": {
        "made": false,
        "fingerprint": "sample",
        "page": "sample"
      },
      "tailscale": {
        "address": "sample"
      },
      "group": {
        "following": {
          "nodeId": "sample",
          "name": "sample"
        },
        "received": {
          "leadName": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "receivedAt": 0,
          "source": "local-authority"
        },
        "followers": [
          {
            "name": "sample",
            "address": "sample",
            "port": 0,
            "covered": false,
            "needs": "sample"
          }
        ],
        "formerHolders": [
          {
            "name": "sample",
            "at": 0,
            "until": 0,
            "source": "local-authority"
          }
        ]
      },
      "reissue": {
        "title": "sample",
        "line": "sample",
        "available": false
      },
      "replaceAuthority": {
        "title": "sample",
        "line": "sample",
        "question": "sample",
        "available": false
      },
      "serve": {
        "title": "sample",
        "line": "sample",
        "available": false
      }
    }
  },
  "tailscale.get": {
    "methodId": "tailscale.get",
    "http": null,
    "status": 200,
    "body": {
      "available": false,
      "loggedIn": false,
      "magicDnsName": "sample",
      "httpsUrl": "sample",
      "detail": "sample",
      "lastServe": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "activeServe": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      }
    }
  },
  "tailscale.serve.run": {
    "methodId": "tailscale.serve.run",
    "http": null,
    "status": 200,
    "body": {
      "receipt": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "publicBaseUrlUpdated": false,
      "receiptRecorded": false,
      "answers": {
        "ok": false,
        "detail": "sample"
      }
    }
  },
  "tailscale.serve.stop": {
    "methodId": "tailscale.serve.stop",
    "http": null,
    "status": 200,
    "body": {
      "receipt": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "publicBaseUrlRestored": false,
      "publicBaseUrlDetail": "sample",
      "receiptRecorded": false
    }
  },
  "review.snapshot": {
    "methodId": "review.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/review"
    },
    "status": 200,
    "body": {
      "apiFamilies": [
        "sample"
      ],
      "routes": [
        "sample"
      ],
      "sessions": 0,
      "tasks": 0,
      "pendingApprovals": 0,
      "remoteContracts": 0,
      "panels": 0
    }
  },
  "rewind.apply": {
    "methodId": "rewind.apply",
    "http": null,
    "status": 200,
    "body": {
      "receipt": {
        "sessionId": "sample",
        "turnId": "sample",
        "scope": "files",
        "appliedAt": 0,
        "files": {
          "restored": false,
          "checkpointId": "sample",
          "safetyCheckpointId": "sample",
          "restoredFileCount": 0,
          "removedFileCount": 0
        },
        "conversation": {
          "rewound": false,
          "droppedMessages": 0,
          "undoSnapshotId": "sample"
        },
        "undo": {
          "files": {
            "restoreCheckpointId": "sample"
          },
          "conversation": {
            "undoSnapshotId": "sample",
            "expiresAfter": "sample"
          }
        },
        "warnings": [
          "sample"
        ]
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "planMethod": "sample",
        "options": [
          "sample"
        ]
      }
    }
  },
  "rewind.conversation.host.register": {
    "methodId": "rewind.conversation.host.register",
    "http": null,
    "status": 200,
    "body": {
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      },
      "renewed": false,
      "maxWaitMs": 0,
      "answerTimeoutMs": 0
    }
  },
  "rewind.conversation.host.release": {
    "methodId": "rewind.conversation.host.release",
    "http": null,
    "status": 200,
    "body": {
      "released": false,
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      }
    }
  },
  "rewind.conversation.hosts.list": {
    "methodId": "rewind.conversation.hosts.list",
    "http": null,
    "status": 200,
    "body": {
      "hosts": [
        {
          "hostId": "sample",
          "sessionId": "sample",
          "label": "sample",
          "registeredAt": 0,
          "leaseExpiresAt": 0
        }
      ]
    }
  },
  "rewind.conversation.requests.answer": {
    "methodId": "rewind.conversation.requests.answer",
    "http": null,
    "status": 200,
    "body": {
      "accepted": false,
      "request": {
        "requestId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "kind": "preview",
        "undoSnapshotId": "sample",
        "expectedRevision": "sample",
        "expiresAt": 0
      }
    }
  },
  "rewind.conversation.requests.take": {
    "methodId": "rewind.conversation.requests.take",
    "http": null,
    "status": 200,
    "body": {
      "requests": [
        {
          "requestId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "kind": "preview",
          "undoSnapshotId": "sample",
          "expectedRevision": "sample",
          "expiresAt": 0
        }
      ],
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      }
    }
  },
  "rewind.plan": {
    "methodId": "rewind.plan",
    "http": null,
    "status": 200,
    "body": {
      "sessionId": "sample",
      "turnId": "sample",
      "scope": "files",
      "token": "sample",
      "expiresAt": 0,
      "files": {
        "available": false,
        "checkpointId": "sample",
        "checkpointLabel": "sample",
        "affectedFileCount": 0
      },
      "conversation": {
        "available": false,
        "messagesToDrop": 0,
        "messagesRemaining": 0
      },
      "warnings": [
        "sample"
      ]
    }
  },
  "rewind.undo": {
    "methodId": "rewind.undo",
    "http": null,
    "status": 200,
    "body": {
      "undone": false,
      "sessionId": "sample",
      "undoSnapshotId": "sample",
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ]
      },
      "notSaved": "sample"
    }
  },
  "routes.bindings.create": {
    "methodId": "routes.bindings.create",
    "http": {
      "method": "POST",
      "path": "/api/routes/bindings"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "session",
      "surfaceKind": "tui",
      "surfaceId": "sample",
      "externalId": "sample",
      "sessionPolicy": "create-or-bind",
      "threadPolicy": "preserve",
      "deliveryGuarantee": "best-effort",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "lastSeenAt": 0,
      "createdAt": 0,
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "routes.bindings.delete": {
    "methodId": "routes.bindings.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/routes/bindings/{bindingId}"
    },
    "status": 200,
    "body": {
      "removed": false,
      "id": "sample"
    }
  },
  "routes.bindings.list": {
    "methodId": "routes.bindings.list",
    "http": {
      "method": "GET",
      "path": "/api/routes/bindings"
    },
    "status": 200,
    "body": {
      "bindings": [
        {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "routes.bindings.update": {
    "methodId": "routes.bindings.update",
    "http": {
      "method": "PATCH",
      "path": "/api/routes/bindings/{bindingId}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "session",
      "surfaceKind": "tui",
      "surfaceId": "sample",
      "externalId": "sample",
      "sessionPolicy": "create-or-bind",
      "threadPolicy": "preserve",
      "deliveryGuarantee": "best-effort",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "lastSeenAt": 0,
      "createdAt": 0,
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "routes.snapshot": {
    "methodId": "routes.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/routes"
    },
    "status": 200,
    "body": {
      "totalBindings": 0,
      "activeBindings": 0,
      "recentBindings": 0,
      "bindings": [
        {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "surfaces.list": {
    "methodId": "surfaces.list",
    "http": {
      "method": "GET",
      "path": "/api/surfaces"
    },
    "status": 200,
    "body": {
      "surfaces": [
        {
          "id": "sample",
          "kind": "sample",
          "label": "sample",
          "enabled": false,
          "state": "sample",
          "configuredAt": 0,
          "lastSeenAt": 0,
          "defaultRouteId": "sample",
          "accountId": "sample",
          "capabilities": [
            "sample"
          ],
          "metadata": {}
        }
      ]
    }
  },
  "devices.artifacts.delete": {
    "methodId": "devices.artifacts.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/devices/artifacts/{artifactId}"
    },
    "status": 200,
    "body": {
      "deleted": false,
      "removal": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "fileName": "sample",
        "reason": "sample",
        "removedAt": 0,
        "byteLength": 0
      },
      "detail": "sample"
    }
  },
  "devices.artifacts.list": {
    "methodId": "devices.artifacts.list",
    "http": {
      "method": "GET",
      "path": "/api/devices/artifacts"
    },
    "status": 200,
    "body": {
      "artifacts": [
        {
          "artifactId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "kind": "sample",
          "mediaType": "sample",
          "byteLength": 0,
          "capturedAt": 0,
          "expiresAt": 0,
          "reason": "sample",
          "daemonPath": "sample"
        }
      ],
      "retained": 0,
      "retentionHours": 0
    }
  },
  "devices.artifacts.read": {
    "methodId": "devices.artifacts.read",
    "http": {
      "method": "GET",
      "path": "/api/devices/artifacts/{artifactId}"
    },
    "status": 200,
    "body": {
      "artifact": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "kind": "sample",
        "mediaType": "sample",
        "byteLength": 0,
        "capturedAt": 0,
        "expiresAt": 0,
        "reason": "sample",
        "daemonPath": "sample"
      },
      "dataBase64": "sample"
    }
  },
  "devices.capability.request": {
    "methodId": "devices.capability.request",
    "http": {
      "method": "POST",
      "path": "/api/devices/capability/request"
    },
    "status": 200,
    "body": {
      "ok": false,
      "nodeId": "sample",
      "capabilityId": "sample",
      "capabilityTitle": "sample",
      "authority": "sample",
      "grantId": "sample",
      "data": "sample",
      "artifact": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "kind": "sample",
        "mediaType": "sample",
        "byteLength": 0,
        "capturedAt": 0,
        "expiresAt": 0,
        "reason": "sample",
        "daemonPath": "sample"
      },
      "refusal": "sample",
      "detail": "sample"
    }
  },
  "devices.grants.list": {
    "methodId": "devices.grants.list",
    "http": {
      "method": "GET",
      "path": "/api/devices/grants"
    },
    "status": 200,
    "body": {
      "grants": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "nodeKind": "sample",
          "capabilityId": "sample",
          "capabilityTitle": "sample",
          "scope": "sample",
          "grantedAt": 0,
          "expiresAt": 0,
          "lastUsedAt": 0,
          "useCount": 0,
          "grantedBy": "sample"
        }
      ],
      "audit": [
        {
          "id": "sample",
          "action": "sample",
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "at": 0,
          "actor": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "devices.grants.revoke": {
    "methodId": "devices.grants.revoke",
    "http": {
      "method": "POST",
      "path": "/api/devices/grants/revoke"
    },
    "status": 200,
    "body": {
      "revoked": 0,
      "removals": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "scope": "sample",
          "reason": "sample",
          "removedAt": 0
        }
      ]
    }
  },
  "devices.housekeeping.run": {
    "methodId": "devices.housekeeping.run",
    "http": {
      "method": "POST",
      "path": "/api/devices/housekeeping"
    },
    "status": 200,
    "body": {
      "summary": "sample",
      "sweptAt": 0,
      "grantsRemoved": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "scope": "sample",
          "reason": "sample",
          "removedAt": 0
        }
      ],
      "grantsRetained": 0,
      "capturesRemoved": [
        {
          "artifactId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "fileName": "sample",
          "reason": "sample",
          "removedAt": 0,
          "byteLength": 0
        }
      ],
      "capturesRetained": 0,
      "bytesReclaimed": 0
    }
  },
  "devices.nodes.list": {
    "methodId": "devices.nodes.list",
    "http": {
      "method": "GET",
      "path": "/api/devices/nodes"
    },
    "status": 200,
    "body": {
      "nodes": [
        {
          "nodeId": "sample",
          "nodeKind": "sample",
          "nodeKindLabel": "sample",
          "label": "sample",
          "platform": "sample",
          "appVersion": "sample",
          "contractVersion": 0,
          "contractCompatible": false,
          "supported": [
            "sample"
          ],
          "undeclared": [
            "sample"
          ],
          "gatedBySecureContext": [
            "sample"
          ],
          "unknownDeclared": [
            "sample"
          ]
        }
      ],
      "capabilities": [
        {
          "id": "sample",
          "family": "sample",
          "title": "sample",
          "purpose": "sample",
          "effect": "sample",
          "sensitivity": "sample",
          "producesArtifact": false,
          "allowAlwaysOffered": false
        }
      ],
      "mode": "sample",
      "allowAlwaysOffer": "sample",
      "captureRetentionHours": 0
    }
  },
  "runtime.metrics.get": {
    "methodId": "runtime.metrics.get",
    "http": {
      "method": "GET",
      "path": "/api/runtime/metrics"
    },
    "status": 200,
    "body": {
      "counters": {},
      "gauges": {},
      "histograms": {},
      "toolFormat": {
        "byModel": {},
        "byClass": {}
      }
    }
  },
  "scheduler.capacity": {
    "methodId": "scheduler.capacity",
    "http": {
      "method": "GET",
      "path": "/api/runtime/scheduler"
    },
    "status": 200,
    "body": {
      "slotsTotal": 0,
      "slotsInUse": 0,
      "queueDepth": 0,
      "oldestQueuedAgeMs": 0
    }
  },
  "services.install": {
    "methodId": "services.install",
    "http": {
      "method": "POST",
      "path": "/api/service/install"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.restart": {
    "methodId": "services.restart",
    "http": {
      "method": "POST",
      "path": "/api/service/restart"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.start": {
    "methodId": "services.start",
    "http": {
      "method": "POST",
      "path": "/api/service/start"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.status": {
    "methodId": "services.status",
    "http": {
      "method": "GET",
      "path": "/api/service/status"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.stop": {
    "methodId": "services.stop",
    "http": {
      "method": "POST",
      "path": "/api/service/stop"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.uninstall": {
    "methodId": "services.uninstall",
    "http": {
      "method": "POST",
      "path": "/api/service/uninstall"
    },
    "status": 200,
    "body": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "sessions.changes.get": {
    "methodId": "sessions.changes.get",
    "http": null,
    "status": 200,
    "body": {
      "sessionId": "sample",
      "checkpointCount": 0,
      "checkpointIds": [
        "sample"
      ],
      "from": "sample",
      "baseUnavailable": false,
      "attributionApproximate": false,
      "to": "sample",
      "files": [
        "sample"
      ],
      "nativeRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "unifiedDiff": "sample",
      "stat": "sample"
    }
  },
  "sessions.checkpoints.changed": {
    "methodId": "sessions.checkpoints.changed",
    "http": null,
    "status": 200,
    "body": {
      "announced": false
    }
  },
  "sessions.close": {
    "methodId": "sessions.close",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/close"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.contextUsage.get": {
    "methodId": "sessions.contextUsage.get",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}/context-usage"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "estimatedContextTokens": 0,
      "contextWindow": 0,
      "contextUsagePct": 0,
      "contextRemainingTokens": 0,
      "contextWindowSource": "provider_api",
      "contextWindowOrigin": {
        "kind": "user_override"
      },
      "contextWindowAcceptedFloor": 0,
      "estimated": false
    }
  },
  "sessions.create": {
    "methodId": "sessions.create",
    "http": {
      "method": "POST",
      "path": "/api/sessions"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.delete": {
    "methodId": "sessions.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "deleted": false
    }
  },
  "sessions.detach": {
    "methodId": "sessions.detach",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/detach"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.followUp": {
    "methodId": "sessions.followUp",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/follow-up"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "message": {
        "id": "sample",
        "sessionId": "sample",
        "role": "user",
        "body": "sample",
        "createdAt": 0,
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "routeId": "sample",
        "agentId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "metadata": {}
      },
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      },
      "mode": "spawn",
      "agentId": "sample"
    }
  },
  "sessions.get": {
    "methodId": "sessions.get",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "body": "sample",
          "createdAt": 0,
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "routeId": "sample",
          "agentId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "metadata": {}
        }
      ],
      "total": 0,
      "offset": 0,
      "nextOffset": 0,
      "hasMore": false
    }
  },
  "sessions.hosted.attach": {
    "methodId": "sessions.hosted.attach",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "history": [
        {
          "role": "user",
          "content": "sample",
          "at": 0,
          "toolCalls": [
            {
              "id": "sample",
              "name": "sample",
              "arguments": {}
            }
          ],
          "callId": "sample",
          "correlationId": "sample"
        }
      ],
      "historyAsOf": 0
    }
  },
  "sessions.hosted.create": {
    "methodId": "sessions.hosted.create",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.detach": {
    "methodId": "sessions.hosted.detach",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.history": {
    "methodId": "sessions.hosted.history",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "history": [
        {
          "role": "user",
          "content": "sample",
          "at": 0,
          "toolCalls": [
            {
              "id": "sample",
              "name": "sample",
              "arguments": {}
            }
          ],
          "callId": "sample",
          "correlationId": "sample"
        }
      ]
    }
  },
  "sessions.hosted.kill": {
    "methodId": "sessions.hosted.kill",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.list": {
    "methodId": "sessions.hosted.list",
    "http": null,
    "status": 200,
    "body": {
      "sessions": [
        {
          "id": "sample",
          "nativeConversation": true,
          "workspaceRoot": "sample",
          "title": "sample",
          "status": "idle",
          "detachPolicy": "kill",
          "effectiveDetachPolicy": "kill",
          "attachedClients": [
            "sample"
          ],
          "providerId": "sample",
          "modelId": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "turnCount": 0,
          "messageCount": 0,
          "lastTurnAt": 0,
          "terminatedAt": 0,
          "terminatedReason": "sample",
          "restoredFromDisk": false,
          "originSurface": "sample",
          "clientOrigin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "owners": [
            "sample"
          ],
          "permissionMode": "ask-me",
          "harness": "native",
          "contractIds": [
            "sample"
          ],
          "saveError": "sample"
        }
      ]
    }
  },
  "sessions.hosted.share": {
    "methodId": "sessions.hosted.share",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "owners": [
        "sample"
      ],
      "added": false
    }
  },
  "sessions.hosted.unshare": {
    "methodId": "sessions.hosted.unshare",
    "http": null,
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "owners": [
        "sample"
      ],
      "removed": false
    }
  },
  "sessions.hosted.workspaces": {
    "methodId": "sessions.hosted.workspaces",
    "http": null,
    "status": 200,
    "body": {
      "roots": [
        "sample"
      ]
    }
  },
  "sessions.inputs.cancel": {
    "methodId": "sessions.inputs.cancel",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/inputs/{inputId}/cancel"
    },
    "status": 200,
    "body": {
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      }
    }
  },
  "sessions.inputs.deliver": {
    "methodId": "sessions.inputs.deliver",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/inputs/{inputId}/deliver"
    },
    "status": 200,
    "body": {
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      }
    }
  },
  "sessions.inputs.list": {
    "methodId": "sessions.inputs.list",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}/inputs"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "inputs": [
        {
          "id": "sample",
          "sessionId": "sample",
          "intent": "submit",
          "state": "queued",
          "correlationId": "sample",
          "causationId": "sample",
          "body": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "routeId": "sample",
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "externalId": "sample",
          "threadId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "activeAgentId": "sample",
          "metadata": {},
          "routing": {
            "providerId": "sample",
            "modelId": "sample",
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ],
            "helperModel": {
              "providerId": "sample",
              "modelId": "sample"
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "tools": [
              "sample"
            ],
            "reasoningEffort": "none"
          },
          "error": "sample"
        }
      ],
      "more": false,
      "next": "sample"
    }
  },
  "sessions.integration.snapshot": {
    "methodId": "sessions.integration.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/session"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "title": "sample",
      "status": "sample",
      "recoveryState": "sample",
      "projectRoot": "sample",
      "isResumed": false,
      "resumedFromId": "sample",
      "compactionState": "sample",
      "lastCompactedAt": 0,
      "lineage": [
        "sample"
      ]
    }
  },
  "sessions.list": {
    "methodId": "sessions.list",
    "http": {
      "method": "GET",
      "path": "/api/sessions"
    },
    "status": 200,
    "body": {
      "totals": {
        "sessions": 0,
        "active": 0,
        "closed": 0
      },
      "sessions": [
        {
          "id": "sample",
          "kind": "sample",
          "project": "sample",
          "title": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "lastMessageAt": 0,
          "closedAt": 0,
          "lastActivityAt": 0,
          "messageCount": 0,
          "retainedMessageCount": 0,
          "channelPermissionMode": "ask-me",
          "channelPermissionModeRevision": 0,
          "pendingInputCount": 0,
          "routeIds": [
            "sample"
          ],
          "surfaceKinds": [
            "sample"
          ],
          "participants": [
            {
              "surfaceKind": "sample",
              "surfaceId": "sample",
              "externalId": "sample",
              "userId": "sample",
              "displayName": "sample",
              "routeId": "sample",
              "lastSeenAt": 0
            }
          ],
          "activeAgentId": "sample",
          "lastAgentId": "sample",
          "lastAgentModel": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ],
      "unreadable": [
        {
          "kind": "session",
          "id": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "sessions.messages.create": {
    "methodId": "sessions.messages.create",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/messages"
    },
    "status": 200,
    "body": {
      "messageId": "sample",
      "sessionId": "sample",
      "inputId": "sample",
      "mode": "spawn"
    }
  },
  "sessions.messages.list": {
    "methodId": "sessions.messages.list",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}/messages"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "body": "sample",
          "createdAt": 0,
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "routeId": "sample",
          "agentId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "metadata": {}
        }
      ],
      "total": 0,
      "offset": 0,
      "nextOffset": 0,
      "hasMore": false
    }
  },
  "sessions.permissionMode.get": {
    "methodId": "sessions.permissionMode.get",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}/permission-mode"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "mode": "ask-me",
      "chosenMode": "ask-me",
      "reason": "sample",
      "words": {
        "chosen": "sample",
        "inForce": "sample",
        "chosenWhen": "sample",
        "chosenShort": "sample",
        "because": "sample",
        "failure": false,
        "sentence": "sample",
        "asksBefore": "sample"
      }
    }
  },
  "sessions.permissionMode.set": {
    "methodId": "sessions.permissionMode.set",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/permission-mode"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "mode": "ask-me",
      "previousMode": "ask-me"
    }
  },
  "sessions.queuedMessages.delete": {
    "methodId": "sessions.queuedMessages.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/sessions/{sessionId}/queued-messages/{messageId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "id": "sample",
      "deleted": false
    }
  },
  "sessions.queuedMessages.edit": {
    "methodId": "sessions.queuedMessages.edit",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/queued-messages/{messageId}"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "id": "sample",
      "text": "sample"
    }
  },
  "sessions.queuedMessages.list": {
    "methodId": "sessions.queuedMessages.list",
    "http": {
      "method": "GET",
      "path": "/api/sessions/{sessionId}/queued-messages"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "queuedAt": 0,
          "text": "sample"
        }
      ]
    }
  },
  "sessions.register": {
    "methodId": "sessions.register",
    "http": {
      "method": "POST",
      "path": "/api/sessions/register"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "reopened": false,
      "conflict": {
        "status": "closed"
      }
    }
  },
  "sessions.reopen": {
    "methodId": "sessions.reopen",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/reopen"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.search": {
    "methodId": "sessions.search",
    "http": null,
    "status": 200,
    "body": {
      "sessions": [
        {
          "id": "sample",
          "kind": "sample",
          "project": "sample",
          "title": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "lastMessageAt": 0,
          "closedAt": 0,
          "lastActivityAt": 0,
          "messageCount": 0,
          "retainedMessageCount": 0,
          "channelPermissionMode": "ask-me",
          "channelPermissionModeRevision": 0,
          "pendingInputCount": 0,
          "routeIds": [
            "sample"
          ],
          "surfaceKinds": [
            "sample"
          ],
          "participants": [
            {
              "surfaceKind": "sample",
              "surfaceId": "sample",
              "externalId": "sample",
              "userId": "sample",
              "displayName": "sample",
              "routeId": "sample",
              "lastSeenAt": 0
            }
          ],
          "activeAgentId": "sample",
          "lastAgentId": "sample",
          "lastAgentModel": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ],
      "nextCursor": "sample",
      "hasMore": false
    }
  },
  "sessions.steer": {
    "methodId": "sessions.steer",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/steer"
    },
    "status": 200,
    "body": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "message": {
        "id": "sample",
        "sessionId": "sample",
        "role": "user",
        "body": "sample",
        "createdAt": 0,
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "routeId": "sample",
        "agentId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "metadata": {}
      },
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      },
      "mode": "spawn",
      "agentId": "sample"
    }
  },
  "sessions.toolCalls.cancel": {
    "methodId": "sessions.toolCalls.cancel",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/tool-calls/{callId}/cancel"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "callId": "sample",
      "cancelled": false
    }
  },
  "sessions.turns.cancel": {
    "methodId": "sessions.turns.cancel",
    "http": {
      "method": "POST",
      "path": "/api/sessions/{sessionId}/turns/cancel"
    },
    "status": 200,
    "body": {
      "sessionId": "sample",
      "expectedTurnId": "sample",
      "status": "cancellation-requested",
      "activeTurnId": "sample"
    }
  },
  "security.settings": {
    "methodId": "security.settings",
    "http": {
      "method": "GET",
      "path": "/api/security-settings"
    },
    "status": 200,
    "body": {
      "settings": [
        {
          "key": "sample",
          "type": "setting",
          "defaultState": "sample",
          "currentState": "sample",
          "value": "sample",
          "defaultValue": "sample",
          "insecure": false,
          "securityRelevant": false,
          "summary": "sample",
          "insecureWhen": "sample",
          "enablementEffect": "sample",
          "enablementRequirements": [
            "sample"
          ],
          "operationalNotes": [
            "sample"
          ]
        }
      ]
    }
  },
  "settings.snapshot": {
    "methodId": "settings.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/settings"
    },
    "status": 200,
    "body": {
      "available": false,
      "reason": "sample"
    }
  },
  "skills.create": {
    "methodId": "skills.create",
    "http": {
      "method": "POST",
      "path": "/api/skills"
    },
    "status": 200,
    "body": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "skills.delete": {
    "methodId": "skills.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/skills/{name}"
    },
    "status": 200,
    "body": {
      "name": "sample",
      "deleted": false,
      "path": "sample"
    }
  },
  "skills.get": {
    "methodId": "skills.get",
    "http": {
      "method": "GET",
      "path": "/api/skills/{name}"
    },
    "status": 200,
    "body": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "skills.list": {
    "methodId": "skills.list",
    "http": {
      "method": "GET",
      "path": "/api/skills"
    },
    "status": 200,
    "body": {
      "skills": [
        {
          "name": "sample",
          "description": "sample",
          "metadata": {},
          "updatedAt": 0,
          "origin": "project-local",
          "path": "sample"
        }
      ]
    }
  },
  "skills.update": {
    "methodId": "skills.update",
    "http": {
      "method": "POST",
      "path": "/api/skills/{name}/update"
    },
    "status": 200,
    "body": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "tasks.cancel": {
    "methodId": "tasks.cancel",
    "http": {
      "method": "POST",
      "path": "/api/tasks/{taskId}/cancel"
    },
    "status": 200,
    "body": {
      "retried": false,
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      },
      "agentId": "sample"
    }
  },
  "tasks.create": {
    "methodId": "tasks.create",
    "http": {
      "method": "POST",
      "path": "/task"
    },
    "status": 200,
    "body": {
      "acknowledged": false,
      "mode": "sample",
      "sessionId": "sample",
      "agentId": "sample",
      "status": "sample",
      "task": "sample",
      "model": "sample",
      "tools": [
        "sample"
      ]
    }
  },
  "tasks.get": {
    "methodId": "tasks.get",
    "http": {
      "method": "GET",
      "path": "/api/tasks/{taskId}"
    },
    "status": 200,
    "body": {
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      }
    }
  },
  "tasks.list": {
    "methodId": "tasks.list",
    "http": {
      "method": "GET",
      "path": "/api/tasks"
    },
    "status": 200,
    "body": {
      "queued": 0,
      "running": 0,
      "blocked": 0,
      "totals": {
        "created": 0,
        "completed": 0,
        "failed": 0,
        "cancelled": 0
      },
      "tasks": [
        {
          "id": "sample",
          "kind": "exec",
          "title": "sample",
          "description": "sample",
          "status": "queued",
          "owner": "sample",
          "cancellable": false,
          "parentTaskId": "sample",
          "childTaskIds": [
            "sample"
          ],
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "exitCode": 0,
          "error": "sample",
          "result": "sample",
          "correlationId": "sample",
          "turnId": "sample"
        }
      ],
      "withheld": "sample"
    }
  },
  "tasks.retry": {
    "methodId": "tasks.retry",
    "http": {
      "method": "POST",
      "path": "/api/tasks/{taskId}/retry"
    },
    "status": 200,
    "body": {
      "retried": false,
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      },
      "agentId": "sample"
    }
  },
  "tasks.status": {
    "methodId": "tasks.status",
    "http": {
      "method": "GET",
      "path": "/task/{agentId}"
    },
    "status": 200,
    "body": {
      "agentId": "sample",
      "task": "sample",
      "status": "sample",
      "model": "sample",
      "tools": [
        "sample"
      ],
      "durationMs": 0,
      "toolCallCount": 0,
      "progress": "sample",
      "error": "sample"
    }
  },
  "telemetry.errors.list": {
    "methodId": "telemetry.errors.list",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/errors"
    },
    "status": 200,
    "body": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "id": "sample",
          "domain": "sample",
          "type": "sample",
          "timestamp": 0,
          "severity": "debug",
          "traceId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "taskId": "sample",
          "source": "sample",
          "message": "sample",
          "payload": "sample",
          "attributes": {},
          "error": {
            "name": "sample",
            "message": "sample",
            "summary": "sample",
            "hint": "sample",
            "code": "sample",
            "category": "authentication",
            "source": "provider",
            "recoverable": false,
            "statusCode": 0,
            "provider": "sample",
            "operation": "sample",
            "phase": "sample",
            "requestId": "sample",
            "providerCode": "sample",
            "providerType": "sample",
            "retryAfterMs": 0
          }
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "telemetry.events.list": {
    "methodId": "telemetry.events.list",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/events"
    },
    "status": 200,
    "body": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "id": "sample",
          "domain": "sample",
          "type": "sample",
          "timestamp": 0,
          "severity": "debug",
          "traceId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "taskId": "sample",
          "source": "sample",
          "message": "sample",
          "payload": "sample",
          "attributes": {},
          "error": {
            "name": "sample",
            "message": "sample",
            "summary": "sample",
            "hint": "sample",
            "code": "sample",
            "category": "authentication",
            "source": "provider",
            "recoverable": false,
            "statusCode": 0,
            "provider": "sample",
            "operation": "sample",
            "phase": "sample",
            "requestId": "sample",
            "providerCode": "sample",
            "providerType": "sample",
            "retryAfterMs": 0
          }
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "telemetry.metrics.get": {
    "methodId": "telemetry.metrics.get",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/metrics"
    },
    "status": 200,
    "body": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "generatedAt": 0,
      "runtime": {
        "sessionId": "sample",
        "conversationSessionId": "sample",
        "sessionStatus": "sample",
        "traceExport": {
          "recording": false,
          "endpoints": [
            "sample"
          ],
          "unreachable": [
            "sample"
          ]
        },
        "tasks": {
          "total": 0,
          "queued": 0,
          "running": 0,
          "blocked": 0
        },
        "agents": {
          "total": 0,
          "active": 0
        },
        "approvals": {
          "pending": 0
        }
      },
      "sessionMetrics": {
        "turns": 0,
        "toolCalls": 0,
        "toolErrors": 0,
        "agentsSpawned": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "permissionPrompts": 0,
        "permissionDenials": 0,
        "errors": 0,
        "warnings": 0
      },
      "aggregates": {
        "totalEvents": 0,
        "totalErrors": 0,
        "totalWarnings": 0,
        "totalSpans": 0,
        "byDomain": {},
        "byEventType": {},
        "errorsByCategory": {}
      }
    }
  },
  "telemetry.otlp.logs": {
    "methodId": "telemetry.otlp.logs",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/otlp/v1/logs"
    },
    "status": 200,
    "body": {
      "resourceLogs": [
        {}
      ]
    }
  },
  "telemetry.otlp.metrics": {
    "methodId": "telemetry.otlp.metrics",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/otlp/v1/metrics"
    },
    "status": 200,
    "body": {
      "resourceMetrics": [
        {}
      ]
    }
  },
  "telemetry.otlp.traces": {
    "methodId": "telemetry.otlp.traces",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/otlp/v1/traces"
    },
    "status": 200,
    "body": {
      "resourceSpans": [
        {}
      ]
    }
  },
  "telemetry.snapshot": {
    "methodId": "telemetry.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry"
    },
    "status": 200,
    "body": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "generatedAt": 0,
      "service": {
        "name": "sample",
        "version": "sample"
      },
      "capabilities": {
        "signals": {
          "events": false,
          "errors": false,
          "metrics": false,
          "traces": false
        },
        "encodings": {
          "json": false,
          "sse": false,
          "otlpJson": {
            "traces": false,
            "metrics": false,
            "logs": false
          }
        }
      },
      "runtime": {
        "sessionId": "sample",
        "conversationSessionId": "sample",
        "sessionStatus": "sample",
        "traceExport": {
          "recording": false,
          "endpoints": [
            "sample"
          ],
          "unreachable": [
            "sample"
          ]
        },
        "tasks": {
          "total": 0,
          "queued": 0,
          "running": 0,
          "blocked": 0
        },
        "agents": {
          "total": 0,
          "active": 0
        },
        "approvals": {
          "pending": 0
        }
      },
      "sessionMetrics": {
        "turns": 0,
        "toolCalls": 0,
        "toolErrors": 0,
        "agentsSpawned": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "permissionPrompts": 0,
        "permissionDenials": 0,
        "errors": 0,
        "warnings": 0
      },
      "aggregates": {
        "totalEvents": 0,
        "totalErrors": 0,
        "totalWarnings": 0,
        "totalSpans": 0,
        "byDomain": {},
        "byEventType": {},
        "errorsByCategory": {}
      },
      "recent": {
        "events": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "id": "sample",
              "domain": "sample",
              "type": "sample",
              "timestamp": 0,
              "severity": "debug",
              "traceId": "sample",
              "sessionId": "sample",
              "turnId": "sample",
              "agentId": "sample",
              "taskId": "sample",
              "source": "sample",
              "message": "sample",
              "payload": "sample",
              "attributes": {},
              "error": {
                "name": "sample",
                "message": "sample",
                "summary": "sample",
                "hint": "sample",
                "code": "sample",
                "category": "authentication",
                "source": "provider",
                "recoverable": false,
                "statusCode": 0,
                "provider": "sample",
                "operation": "sample",
                "phase": "sample",
                "requestId": "sample",
                "providerCode": "sample",
                "providerType": "sample",
                "retryAfterMs": 0
              }
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        },
        "errors": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "id": "sample",
              "domain": "sample",
              "type": "sample",
              "timestamp": 0,
              "severity": "debug",
              "traceId": "sample",
              "sessionId": "sample",
              "turnId": "sample",
              "agentId": "sample",
              "taskId": "sample",
              "source": "sample",
              "message": "sample",
              "payload": "sample",
              "attributes": {},
              "error": {
                "name": "sample",
                "message": "sample",
                "summary": "sample",
                "hint": "sample",
                "code": "sample",
                "category": "authentication",
                "source": "provider",
                "recoverable": false,
                "statusCode": 0,
                "provider": "sample",
                "operation": "sample",
                "phase": "sample",
                "requestId": "sample",
                "providerCode": "sample",
                "providerType": "sample",
                "retryAfterMs": 0
              }
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        },
        "spans": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "name": "sample",
              "kind": 0,
              "spanContext": {
                "traceId": "sample",
                "spanId": "sample",
                "isValid": false
              },
              "parentSpanId": "sample",
              "startTimeMs": 0,
              "endTimeMs": 0,
              "durationMs": 0,
              "attributes": {},
              "events": [
                {
                  "name": "sample",
                  "timestamp": 0,
                  "attributes": {}
                }
              ],
              "status": {
                "code": 0,
                "message": "sample"
              },
              "instrumentationScope": "sample"
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        }
      }
    }
  },
  "telemetry.stream": {
    "methodId": "telemetry.stream",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/stream"
    },
    "status": 200,
    "body": {
      "version": 0,
      "capabilities": {
        "signals": {
          "events": false,
          "errors": false,
          "metrics": false,
          "traces": false
        },
        "encodings": {
          "json": false,
          "sse": false,
          "otlpJson": {
            "traces": false,
            "metrics": false,
            "logs": false
          }
        }
      },
      "view": "safe",
      "rawAccessible": false,
      "resumedFrom": "sample",
      "gap": false,
      "truncated": false
    }
  },
  "telemetry.traces.list": {
    "methodId": "telemetry.traces.list",
    "http": {
      "method": "GET",
      "path": "/api/v1/telemetry/traces"
    },
    "status": 200,
    "body": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "name": "sample",
          "kind": 0,
          "spanContext": {
            "traceId": "sample",
            "spanId": "sample",
            "isValid": false
          },
          "parentSpanId": "sample",
          "startTimeMs": 0,
          "endTimeMs": 0,
          "durationMs": 0,
          "attributes": {},
          "events": [
            {
              "name": "sample",
              "timestamp": 0,
              "attributes": {}
            }
          ],
          "status": {
            "code": 0,
            "message": "sample"
          },
          "instrumentationScope": "sample"
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "voice.providers.list": {
    "methodId": "voice.providers.list",
    "http": {
      "method": "GET",
      "path": "/api/voice/providers"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ]
        }
      ]
    }
  },
  "voice.realtime.session": {
    "methodId": "voice.realtime.session",
    "http": {
      "method": "POST",
      "path": "/api/voice/realtime/session"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "sessionId": "sample",
      "transport": "sample",
      "url": "sample",
      "expiresAt": 0,
      "headers": {},
      "metadata": {}
    }
  },
  "voice.status": {
    "methodId": "voice.status",
    "http": {
      "method": "GET",
      "path": "/api/voice"
    },
    "status": 200,
    "body": {
      "enabled": false,
      "providerCount": 0,
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "state": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "detail": "sample",
          "metadata": {}
        }
      ],
      "note": "sample"
    }
  },
  "voice.stt": {
    "methodId": "voice.stt",
    "http": {
      "method": "POST",
      "path": "/api/voice/stt"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "text": "sample",
      "language": "sample",
      "segments": [
        {
          "text": "sample",
          "startMs": 0,
          "endMs": 0,
          "confidence": 0
        }
      ],
      "metadata": {}
    }
  },
  "voice.tts": {
    "methodId": "voice.tts",
    "http": {
      "method": "POST",
      "path": "/api/voice/tts"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "audio": {
        "mimeType": "sample",
        "format": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "sampleRateHz": 0,
        "durationMs": 0,
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "voice.tts.stream": {
    "methodId": "voice.tts.stream",
    "http": {
      "method": "POST",
      "path": "/api/voice/tts/stream"
    },
    "status": 200,
    "body": {
      "contentType": "sample",
      "providerId": "sample",
      "format": "sample"
    }
  },
  "voice.voices.list": {
    "methodId": "voice.voices.list",
    "http": {
      "method": "GET",
      "path": "/api/voice/voices"
    },
    "status": 200,
    "body": {
      "voices": [
        {
          "id": "sample",
          "label": "sample",
          "locale": "sample",
          "gender": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "watchers.create": {
    "methodId": "watchers.create",
    "http": {
      "method": "POST",
      "path": "/api/watchers"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.delete": {
    "methodId": "watchers.delete",
    "http": {
      "method": "DELETE",
      "path": "/api/watchers/{watcherId}"
    },
    "status": 200,
    "body": {
      "removed": false,
      "id": "sample"
    }
  },
  "watchers.list": {
    "methodId": "watchers.list",
    "http": {
      "method": "GET",
      "path": "/api/watchers"
    },
    "status": 200,
    "body": {
      "watchers": [
        {
          "id": "sample",
          "kind": "sample",
          "label": "sample",
          "state": "sample",
          "source": {
            "id": "sample",
            "kind": "sample",
            "label": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "intervalMs": 0,
          "lastHeartbeatAt": 0,
          "sourceLagMs": 0,
          "sourceStatus": "sample",
          "degradedReason": "sample",
          "lastCheckpoint": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "watchers.run": {
    "methodId": "watchers.run",
    "http": {
      "method": "POST",
      "path": "/api/watchers/{watcherId}/run"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.start": {
    "methodId": "watchers.start",
    "http": {
      "method": "POST",
      "path": "/api/watchers/{watcherId}/start"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.stop": {
    "methodId": "watchers.stop",
    "http": {
      "method": "POST",
      "path": "/api/watchers/{watcherId}/stop"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.triggers.cancel": {
    "methodId": "watchers.triggers.cancel",
    "http": null,
    "status": 200,
    "body": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.create": {
    "methodId": "watchers.triggers.create",
    "http": null,
    "status": 200,
    "body": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.grant.list": {
    "methodId": "watchers.triggers.grant.list",
    "http": null,
    "status": 200,
    "body": {
      "grants": [
        {
          "id": "sample",
          "description": "sample",
          "command": "sample",
          "args": [
            "sample"
          ],
          "cwd": "sample",
          "digest": "sample",
          "confirmedBy": "sample",
          "confirmedAt": "sample"
        }
      ]
    }
  },
  "watchers.triggers.grant.register": {
    "methodId": "watchers.triggers.grant.register",
    "http": null,
    "status": 200,
    "body": {
      "grant": {
        "id": "sample",
        "description": "sample",
        "command": "sample",
        "args": [
          "sample"
        ],
        "cwd": "sample",
        "digest": "sample",
        "confirmedBy": "sample",
        "confirmedAt": "sample"
      }
    }
  },
  "watchers.triggers.history": {
    "methodId": "watchers.triggers.history",
    "http": null,
    "status": 200,
    "body": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      },
      "runs": [
        {}
      ]
    }
  },
  "watchers.triggers.list": {
    "methodId": "watchers.triggers.list",
    "http": null,
    "status": 200,
    "body": {
      "ownership": "local",
      "triggers": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "watching": "sample",
          "state": "sample",
          "firedCount": 0,
          "lastFiredAt": "sample",
          "nextCheckAt": "sample",
          "lastError": "sample",
          "droppedLines": 0,
          "owedBatches": 0,
          "next": "sample",
          "storedId": "sample"
        }
      ]
    }
  },
  "watchers.triggers.preview": {
    "methodId": "watchers.triggers.preview",
    "http": null,
    "status": 200,
    "body": {
      "summary": "sample",
      "input": {
        "definition": {}
      }
    }
  },
  "watchers.triggers.reset": {
    "methodId": "watchers.triggers.reset",
    "http": null,
    "status": 200,
    "body": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.status": {
    "methodId": "watchers.triggers.status",
    "http": null,
    "status": 200,
    "body": {
      "ownership": "local",
      "records": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "state": "sample"
        }
      ],
      "message": "sample"
    }
  },
  "watchers.update": {
    "methodId": "watchers.update",
    "http": {
      "method": "PATCH",
      "path": "/api/watchers/{watcherId}"
    },
    "status": 200,
    "body": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "web_search.providers.list": {
    "methodId": "web_search.providers.list",
    "http": {
      "method": "GET",
      "path": "/api/web-search/providers"
    },
    "status": 200,
    "body": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ],
          "requiresAuth": false,
          "configured": false,
          "note": "sample"
        }
      ],
      "defaultProviderId": "sample"
    }
  },
  "web_search.query": {
    "methodId": "web_search.query",
    "http": {
      "method": "POST",
      "path": "/api/web-search/query"
    },
    "status": 200,
    "body": {
      "providerId": "sample",
      "providerLabel": "sample",
      "query": "sample",
      "verbosity": "sample",
      "results": [
        {
          "rank": 0,
          "url": "sample",
          "title": "sample",
          "snippet": "sample",
          "displayUrl": "sample",
          "domain": "sample",
          "type": "sample",
          "providerId": "sample",
          "metadata": {},
          "evidence": [
            {
              "url": "sample",
              "extract": "sample",
              "content": "sample",
              "tokensUsed": 0,
              "status": 0,
              "contentType": "sample",
              "truncated": false,
              "metadata": {}
            }
          ]
        }
      ],
      "instantAnswer": {
        "heading": "sample",
        "answer": "sample",
        "abstract": "sample",
        "source": "sample",
        "url": "sample",
        "image": "sample",
        "type": "sample",
        "related": [
          {
            "text": "sample",
            "url": "sample"
          }
        ],
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "work.branch.discard": {
    "methodId": "work.branch.discard",
    "http": {
      "method": "POST",
      "path": "/api/work/branch/discard"
    },
    "status": 200,
    "body": {
      "title": "sample",
      "branch": "sample"
    }
  },
  "work.branch.merge": {
    "methodId": "work.branch.merge",
    "http": {
      "method": "POST",
      "path": "/api/work/branch/merge"
    },
    "status": 200,
    "body": {
      "title": "sample",
      "branch": "sample"
    }
  },
  "work.list": {
    "methodId": "work.list",
    "http": {
      "method": "GET",
      "path": "/api/work"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "works": [
        {
          "id": "sample",
          "title": "sample",
          "goal": "sample",
          "state": "sample",
          "criteria": [
            "sample"
          ]
        }
      ]
    }
  },
  "work.plan.approve": {
    "methodId": "work.plan.approve",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/approve"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.plan.discard": {
    "methodId": "work.plan.discard",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/discard"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.plan.redo": {
    "methodId": "work.plan.redo",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/redo"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.plan.step.drop": {
    "methodId": "work.plan.step.drop",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/step/drop"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.plan.step.edit": {
    "methodId": "work.plan.step.edit",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/step/edit"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.plan.step.move": {
    "methodId": "work.plan.step.move",
    "http": {
      "method": "POST",
      "path": "/api/work/plan/step/move"
    },
    "status": 200,
    "body": {
      "title": "sample"
    }
  },
  "work.target": {
    "methodId": "work.target",
    "http": {
      "method": "POST",
      "path": "/api/work/target"
    },
    "status": 200,
    "body": {
      "summary": "sample",
      "title": "sample",
      "input": {}
    }
  },
  "workLedger.execution.cancel": {
    "methodId": "workLedger.execution.cancel",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/execution/cancel"
    },
    "status": 200,
    "body": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.resume": {
    "methodId": "workLedger.execution.resume",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/execution/resume"
    },
    "status": 200,
    "body": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.start": {
    "methodId": "workLedger.execution.start",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/execution/start"
    },
    "status": 200,
    "body": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.status": {
    "methodId": "workLedger.execution.status",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/execution/status"
    },
    "status": 200,
    "body": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.history": {
    "methodId": "workLedger.history",
    "http": {
      "method": "GET",
      "path": "/api/work-ledger/history"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "afterSequence": 0,
      "cursor": 0,
      "throughSequence": 0,
      "provenance": "available",
      "hasMore": false,
      "events": [
        {
          "sequence": 0,
          "type": "create",
          "actorId": "sample",
          "requestId": "sample",
          "workId": "sample",
          "attemptId": "sample",
          "at": 0,
          "work": {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "source": {
              "version": 1,
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputId": "sample",
              "sessionId": "sample"
            },
            "revision": 0,
            "criteriaRevision": 0,
            "reportedState": "pending",
            "currentAttemptId": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "attempts": [
            {
              "id": "sample",
              "workId": "sample",
              "predecessorId": "sample",
              "ownerId": "sample",
              "revision": 0,
              "state": "active",
              "report": "sample",
              "blocker": "sample",
              "createdAt": 0,
              "updatedAt": 0
            }
          ],
          "evidence": {
            "id": "sample",
            "target": {
              "workId": "sample",
              "workRevision": 0,
              "criteriaRevision": 0,
              "attemptId": "sample",
              "attemptRevision": 0
            },
            "outcome": "verified",
            "reason": "sample",
            "references": [
              {
                "kind": "decision",
                "ref": "sample",
                "digest": "sample"
              }
            ],
            "source": "host_check",
            "criteriaResults": [
              {
                "criterionIndex": 0,
                "status": "satisfied",
                "references": [
                  "sample"
                ]
              }
            ],
            "actorId": "sample",
            "at": 0
          },
          "reason": "sample"
        }
      ]
    }
  },
  "workLedger.intake.admit": {
    "methodId": "workLedger.intake.admit",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/intake/admit"
    },
    "status": 200,
    "body": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.cancel": {
    "methodId": "workLedger.intake.cancel",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/intake/cancel"
    },
    "status": 200,
    "body": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.capture": {
    "methodId": "workLedger.intake.capture",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/intake/capture"
    },
    "status": 200,
    "body": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.get": {
    "methodId": "workLedger.intake.get",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/intake/get"
    },
    "status": 200,
    "body": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.resume": {
    "methodId": "workLedger.intake.resume",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/intake/resume"
    },
    "status": 200,
    "body": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.project": {
    "methodId": "workLedger.project",
    "http": {
      "method": "GET",
      "path": "/api/work-ledger/project"
    },
    "status": 200,
    "body": {
      "projectId": "sample"
    }
  },
  "workLedger.snapshot": {
    "methodId": "workLedger.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/work-ledger/snapshot"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "revision": 0,
      "cursor": 0,
      "provenance": "available",
      "works": [
        {
          "work": {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "source": {
              "version": 1,
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputId": "sample",
              "sessionId": "sample"
            },
            "revision": 0,
            "criteriaRevision": 0,
            "reportedState": "pending",
            "currentAttemptId": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "attempt": {
            "id": "sample",
            "workId": "sample",
            "predecessorId": "sample",
            "ownerId": "sample",
            "revision": 0,
            "state": "active",
            "report": "sample",
            "blocker": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "verification": {
            "state": "unverified",
            "reason": "sample",
            "evidence": {
              "id": "sample",
              "target": {
                "workId": "sample",
                "workRevision": 0,
                "criteriaRevision": 0,
                "attemptId": "sample",
                "attemptRevision": 0
              },
              "outcome": "verified",
              "reason": "sample",
              "references": [
                {
                  "kind": "decision",
                  "ref": "sample",
                  "digest": "sample"
                }
              ],
              "source": "host_check",
              "criteriaResults": [
                {
                  "criterionIndex": 0,
                  "status": "satisfied",
                  "references": [
                    "sample"
                  ]
                }
              ],
              "actorId": "sample",
              "at": 0
            }
          },
          "attention": [
            {
              "kind": "blocked",
              "reason": "sample"
            }
          ]
        }
      ]
    }
  },
  "workLedger.submission.get": {
    "methodId": "workLedger.submission.get",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/submissions/get"
    },
    "status": 200,
    "body": {
      "kind": "found",
      "receipt": {
        "projectId": "sample",
        "requestId": "sample",
        "inputId": "sample",
        "ledgerRevision": 0,
        "workId": "sample",
        "attemptId": "sample",
        "expectedRevision": {
          "work": 0,
          "criteria": 0,
          "attempt": 0
        },
        "source": {
          "version": 1,
          "sourceId": "sample",
          "sourceRevision": "sample",
          "sessionId": "sample"
        },
        "goal": "sample",
        "criteria": [
          "sample"
        ]
      }
    }
  },
  "workLedger.submit": {
    "methodId": "workLedger.submit",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/submissions"
    },
    "status": 200,
    "body": {
      "kind": "submitted",
      "replayed": false,
      "receipt": {
        "projectId": "sample",
        "requestId": "sample",
        "inputId": "sample",
        "ledgerRevision": 0,
        "workId": "sample",
        "attemptId": "sample",
        "expectedRevision": {
          "work": 0,
          "criteria": 0,
          "attempt": 0
        },
        "source": {
          "version": 1,
          "sourceId": "sample",
          "sourceRevision": "sample",
          "sessionId": "sample"
        },
        "goal": "sample",
        "criteria": [
          "sample"
        ]
      }
    }
  },
  "workLedger.turn.cancel": {
    "methodId": "workLedger.turn.cancel",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/turn/cancel"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.session": {
    "methodId": "workLedger.turn.session",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/turn/session"
    },
    "status": 200,
    "body": {
      "kind": "legacy"
    }
  },
  "workLedger.turn.start": {
    "methodId": "workLedger.turn.start",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/turn/start"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.startAgent": {
    "methodId": "workLedger.turn.startAgent",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/turn/startAgent"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.status": {
    "methodId": "workLedger.turn.status",
    "http": {
      "method": "POST",
      "path": "/api/work-ledger/turn/status"
    },
    "status": 200,
    "body": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workspaces.projects.list": {
    "methodId": "workspaces.projects.list",
    "http": null,
    "status": 200,
    "body": {
      "projects": [
        {
          "root": "sample",
          "label": "sample",
          "daemonFolder": false,
          "reachable": false
        }
      ]
    }
  },
  "workspaces.registrations.add": {
    "methodId": "workspaces.registrations.add",
    "http": {
      "method": "POST",
      "path": "/api/workspaces/registrations"
    },
    "status": 200,
    "body": {
      "workspace": {
        "root": "sample",
        "registeredAt": "sample",
        "label": "sample",
        "origin": "sample",
        "checkpointEligible": false,
        "nativeScope": {
          "id": "sample",
          "canonicalRoot": "sample",
          "generation": 0
        },
        "reachable": false
      },
      "alreadyRegistered": false,
      "nativeScopeGranted": false
    }
  },
  "workspaces.registrations.list": {
    "methodId": "workspaces.registrations.list",
    "http": {
      "method": "GET",
      "path": "/api/workspaces/registrations"
    },
    "status": 200,
    "body": {
      "workspaces": [
        {
          "root": "sample",
          "registeredAt": "sample",
          "label": "sample",
          "origin": "sample",
          "checkpointEligible": false,
          "nativeScope": {
            "id": "sample",
            "canonicalRoot": "sample",
            "generation": 0
          },
          "reachable": false
        }
      ],
      "declines": [
        {
          "root": "sample",
          "declinedAt": "sample"
        }
      ]
    }
  },
  "workspaces.registrations.remove": {
    "methodId": "workspaces.registrations.remove",
    "http": {
      "method": "DELETE",
      "path": "/api/workspaces/registrations"
    },
    "status": 200,
    "body": {
      "root": "sample",
      "removed": false
    }
  },
  "workspaces.resolve": {
    "methodId": "workspaces.resolve",
    "http": {
      "method": "POST",
      "path": "/api/workspaces/resolve"
    },
    "status": 200,
    "body": {
      "path": "sample",
      "status": "covered",
      "coveredBy": "sample",
      "declinedRoot": "sample",
      "viaWorktreeLink": false,
      "reason": "sample"
    }
  },
  "worktrees.discard": {
    "methodId": "worktrees.discard",
    "http": null,
    "status": 200,
    "body": {
      "path": "sample",
      "ok": false,
      "branch": "sample",
      "preservedCommit": "sample",
      "discardedAt": 0,
      "detail": "sample"
    }
  },
  "worktrees.setup.run": {
    "methodId": "worktrees.setup.run",
    "http": null,
    "status": 200,
    "body": {
      "path": "sample",
      "setup": {
        "state": "skipped",
        "startedAt": 0,
        "completedAt": 0,
        "steps": [
          {
            "kind": "command",
            "label": "sample",
            "ok": false,
            "exitCode": 0,
            "output": "sample"
          }
        ],
        "error": "sample"
      },
      "projectCommandsNotUsed": "sample"
    }
  },
  "worktrees.snapshot": {
    "methodId": "worktrees.snapshot",
    "http": {
      "method": "GET",
      "path": "/api/worktrees"
    },
    "status": 200,
    "body": {
      "summary": {
        "total": 0,
        "active": 0,
        "paused": 0,
        "kept": 0,
        "sessionAttached": 0,
        "taskAttached": 0,
        "agentOwned": 0,
        "orchestratorOwned": 0,
        "manualOwned": 0
      },
      "records": [
        {
          "path": "sample",
          "kind": "agent",
          "state": "active",
          "ownerId": "sample",
          "sessionId": "sample",
          "taskId": "sample",
          "setup": {
            "state": "skipped",
            "startedAt": 0,
            "completedAt": 0,
            "steps": [
              {
                "kind": "command",
                "label": "sample",
                "ok": false,
                "exitCode": 0,
                "output": "sample"
              }
            ],
            "error": "sample"
          },
          "updatedAt": 0
        }
      ]
    }
  }
};
