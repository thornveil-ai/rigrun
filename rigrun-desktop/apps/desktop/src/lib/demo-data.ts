// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a pre-written message says produced it, which is nothing.
 *
 * FINISH.md P3-36. Every conversation and every message in this file used to
 * carry `model: 'gemma4:e4b'` or `model: 'gemma4:26b'` — 33 attributions of
 * hand-written prose to a model that has never run in this build. The chip
 * under each reply renders the field verbatim, so a stranger reading the demo
 * was being told which local model wrote each answer.
 *
 * It is deliberately not a plausible model name. Anything that looks like one
 * IS the claim; the only string that cannot be misread is one that says what
 * actually happened. demo-fetch-interceptor imports this rather than spelling
 * its own, because two spellings of "no model" is how they start disagreeing.
 */
export const SCRIPTED_MODEL = 'scripted-sample (no model loaded)';

// ---------------------------------------------------------------------------
// Pre-scripted demo conversations and keyword-matched responses for the
// RigRun interactive demo hosted on GitHub Pages.
// ---------------------------------------------------------------------------

export interface DemoMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: { content: string; summary: string; duration_ms: number };
  model?: string;
  token_count?: number;
  artifacts?: DemoArtifact[];
}

export interface DemoConversation {
  id: string;
  title: string;
  model: string;
  messages: DemoMessage[];
  created_at: string;
  updated_at: string;
}

export interface DemoArtifact {
  id: string;
  type: 'code' | 'html' | 'mermaid' | 'svg' | 'react-component' | 'document';
  title: string;
  language?: string;
  content: string;
}

export interface DemoResponse {
  keywords: string[];
  response: string;
  thinking?: { content: string; summary: string; duration_ms: number };
  model: string;
  artifacts?: DemoArtifact[];
}

// ---------------------------------------------------------------------------
// Demo Conversations
// ---------------------------------------------------------------------------

export const DEMO_CONVERSATIONS: DemoConversation[] = [
  // 1 — Build a REST API in Go
  {
    id: 'demo-conv-1',
    title: 'Build a REST API in Go',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-05T10:15:00Z',
    updated_at: '2026-03-05T10:15:32Z',
    messages: [
      {
        id: 'msg-1-1',
        role: 'user',
        content: 'Build a REST API in Go with CRUD endpoints for a task manager',
        token_count: 16,
      },
      {
        id: 'msg-1-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 487,
        content: `Here's a complete REST API for a task manager using Go's standard \`net/http\` package and a simple in-memory store.

## Data Model

\`\`\`go
package main

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
)

type Task struct {
	ID          string    \`json:"id"\`
	Title       string    \`json:"title"\`
	Description string    \`json:"description"\`
	Completed   bool      \`json:"completed"\`
	CreatedAt   time.Time \`json:"created_at"\`
	UpdatedAt   time.Time \`json:"updated_at"\`
}

var (
	tasks   = make(map[string]Task)
	tasksMu sync.RWMutex
)
\`\`\`

## Handlers

\`\`\`go
func listTasks(w http.ResponseWriter, r *http.Request) {
	tasksMu.RLock()
	defer tasksMu.RUnlock()

	result := make([]Task, 0, len(tasks))
	for _, t := range tasks {
		result = append(result, t)
	}
	json.NewEncoder(w).Encode(result)
}

func createTask(w http.ResponseWriter, r *http.Request) {
	var t Task
	if err := json.NewDecoder(r.Body).Decode(&t); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	t.ID = uuid.NewString()
	t.CreatedAt = time.Now()
	t.UpdatedAt = t.CreatedAt

	tasksMu.Lock()
	tasks[t.ID] = t
	tasksMu.Unlock()

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(t)
}

func getTask(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tasksMu.RLock()
	t, ok := tasks[id]
	tasksMu.RUnlock()
	if !ok {
		http.Error(w, "task not found", http.StatusNotFound)
		return
	}
	json.NewEncoder(w).Encode(t)
}

func updateTask(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tasksMu.Lock()
	defer tasksMu.Unlock()

	existing, ok := tasks[id]
	if !ok {
		http.Error(w, "task not found", http.StatusNotFound)
		return
	}
	if err := json.NewDecoder(r.Body).Decode(&existing); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	existing.UpdatedAt = time.Now()
	tasks[id] = existing
	json.NewEncoder(w).Encode(existing)
}

func deleteTask(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tasksMu.Lock()
	delete(tasks, id)
	tasksMu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}
\`\`\`

## Router & Main

\`\`\`go
func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tasks", listTasks)
	mux.HandleFunc("POST /tasks", createTask)
	mux.HandleFunc("GET /tasks/{id}", getTask)
	mux.HandleFunc("PUT /tasks/{id}", updateTask)
	mux.HandleFunc("DELETE /tasks/{id}", deleteTask)

	http.ListenAndServe(":8080", mux)
}
\`\`\`

**Key design choices:**
- **Go 1.22+ routing** with \`PathValue\` — no third-party router needed.
- **\`sync.RWMutex\`** protects the in-memory map for concurrent access.
- **UUID primary keys** so clients never guess IDs.

Swap the map for a Postgres driver (e.g. \`pgx\`) when you're ready for persistence.`,
      },
    ],
  },

  // 2 — Quantum Computing Explained
  {
    id: 'demo-conv-2',
    title: 'Quantum Computing Explained',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-05T14:30:00Z',
    updated_at: '2026-03-05T14:30:45Z',
    messages: [
      {
        id: 'msg-2-1',
        role: 'user',
        content: "Explain quantum computing to me like I'm a software developer",
        token_count: 13,
      },
      {
        id: 'msg-2-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 612,
        thinking: {
          content:
            "The user is a software developer, so I should use analogies they'd understand. Classical bits vs qubits... superposition is like a function that returns multiple values simultaneously... entanglement is like perfectly correlated distributed state... quantum gates are like logic gates but operate on probability amplitudes... I should cover: qubits, superposition, entanglement, quantum gates, and practical applications like Shor's algorithm and Grover's search.",
          summary: 'Mapped quantum concepts to software analogies',
          duration_ms: 8400,
        },
        content: `# Quantum Computing — A Developer's Mental Model

## Bits vs Qubits

A classical bit is a boolean: \`true\` or \`false\`. A **qubit** is more like a \`Promise<boolean>\` that hasn't resolved yet — it exists in a **superposition** of both states simultaneously, each weighted by a probability amplitude.

\`\`\`
Classical:  bit  = 0 | 1
Quantum:    qubit = α|0⟩ + β|1⟩   where |α|² + |β|² = 1
\`\`\`

When you "observe" (measure) the qubit, the promise resolves — you get \`0\` with probability |α|² or \`1\` with probability |β|².

## Superposition — Parallel Evaluation

Think of it like evaluating a function on **every possible input at once**. With *n* qubits you can represent 2ⁿ states simultaneously. That's why 50 qubits can explore ~10¹⁵ states in parallel — something no classical computer can match.

## Entanglement — Correlated Distributed State

Entanglement is like two goroutines that share a **perfectly synchronized channel** with zero latency, regardless of distance. Measuring one qubit instantly determines the other. This isn't communication — it's pre-correlated state, like two shuffled decks dealt from the same seed.

## Quantum Gates — Logic on Probabilities

| Classical Gate | Quantum Equivalent | What It Does |
|---|---|---|
| NOT | Pauli-X | Flips \`|0⟩ ↔ |1⟩\` |
| — | Hadamard (H) | Creates superposition from a definite state |
| AND (2-bit) | CNOT | Flips target qubit if control is \`|1⟩\` |
| — | Toffoli | Reversible AND (3-qubit) |

Unlike classical gates, quantum gates are **reversible** — no information is lost.

## Practical Applications

- **Shor's Algorithm** — Factors large integers in polynomial time. This is why quantum computers threaten RSA encryption.
- **Grover's Search** — Searches an unsorted database in O(√n) instead of O(n). Think of it as a turbo-charged \`Array.find()\`.
- **Quantum Simulation** — Models molecular interactions for drug discovery and materials science.

## The Catch

Qubits are fragile. **Decoherence** is like a race condition you can never fully prevent — environmental noise collapses superposition. Current machines (IBM's 1,000+ qubit Eagle, Google's Willow) still need aggressive error correction.

**TL;DR:** Quantum computing isn't faster classical computing. It's a fundamentally different computation model that excels at specific problem classes — optimization, cryptography, and simulation — where classical algorithms hit exponential walls.`,
      },
    ],
  },

  // 3 — React Dashboard Component
  {
    id: 'demo-conv-3',
    title: 'React Dashboard Component',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-05T16:00:00Z',
    updated_at: '2026-03-05T16:00:28Z',
    messages: [
      {
        id: 'msg-3-1',
        role: 'user',
        content: 'Create a React dashboard with a stats overview and a chart',
        token_count: 14,
      },
      {
        id: 'msg-3-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 534,
        content: `Here's a clean dashboard component with stat cards and a revenue chart area:

\`\`\`tsx
import React from 'react';

interface StatCardProps {
  title: string;
  value: string;
  change: string;
  positive: boolean;
}

const StatCard: React.FC<StatCardProps> = ({ title, value, change, positive }) => (
  <div style={{
    background: '#ffffff',
    borderRadius: '12px',
    padding: '24px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
    flex: 1,
    minWidth: '200px',
  }}>
    <p style={{ color: '#6b7280', fontSize: '14px', margin: 0 }}>{title}</p>
    <h2 style={{ fontSize: '28px', margin: '8px 0 4px' }}>{value}</h2>
    <span style={{ color: positive ? '#10b981' : '#ef4444', fontSize: '13px' }}>
      {positive ? '↑' : '↓'} {change}
    </span>
  </div>
);

const stats: StatCardProps[] = [
  { title: 'Total Users',      value: '24,891', change: '12.5% from last month', positive: true },
  { title: 'Revenue',          value: '$84,320', change: '8.2% from last month',  positive: true },
  { title: 'Growth Rate',      value: '23.1%',  change: '2.1% from last month',  positive: true },
  { title: 'Active Sessions',  value: '1,429',  change: '3.8% from last hour',   positive: false },
];

const revenueData = [42, 58, 45, 72, 68, 85, 91, 76, 88, 95, 102, 110];
const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const Dashboard: React.FC = () => {
  const maxVal = Math.max(...revenueData);

  return (
    <div style={{ padding: '32px', background: '#f3f4f6', minHeight: '100vh' }}>
      <h1 style={{ fontSize: '24px', marginBottom: '24px' }}>Dashboard Overview</h1>

      {/* Stat Cards */}
      <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginBottom: '32px' }}>
        {stats.map((s) => <StatCard key={s.title} {...s} />)}
      </div>

      {/* Revenue Chart */}
      <div style={{
        background: '#ffffff',
        borderRadius: '12px',
        padding: '24px',
        boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
      }}>
        <h3 style={{ marginTop: 0 }}>Monthly Revenue ($k)</h3>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', height: '200px' }}>
          {revenueData.map((val, i) => (
            <div key={months[i]} style={{ flex: 1, textAlign: 'center' }}>
              <div
                style={{
                  height: \`\${(val / maxVal) * 180}px\`,
                  background: 'linear-gradient(180deg, #6366f1, #818cf8)',
                  borderRadius: '6px 6px 0 0',
                  transition: 'height 0.3s ease',
                }}
                title={\`$\${val}k\`}
              />
              <span style={{ fontSize: '11px', color: '#6b7280' }}>{months[i]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default Dashboard;
\`\`\`

**Highlights:**
- **Four stat cards** — users, revenue, growth, active sessions — with color-coded trend indicators.
- **Bar chart** — pure CSS, no charting library needed. Each bar scales proportionally to the max value.
- **Responsive layout** — \`flex-wrap\` on the stat row lets cards stack on narrow screens.

Drop in a charting library like **Recharts** or **Nivo** when you need interactive tooltips and line/area charts.`,
        artifacts: [
          {
            id: 'artifact-conv3-dashboard',
            type: 'react-component',
            title: 'Dashboard Overview',
            language: 'tsx',
            content: `import React from 'react';

interface StatCardProps {
  title: string;
  value: string;
  change: string;
  positive: boolean;
}

const StatCard: React.FC<StatCardProps> = ({ title, value, change, positive }) => (
  <div style={{
    background: '#ffffff',
    borderRadius: '12px',
    padding: '24px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
    flex: 1,
    minWidth: '200px',
  }}>
    <p style={{ color: '#6b7280', fontSize: '14px', margin: 0 }}>{title}</p>
    <h2 style={{ fontSize: '28px', margin: '8px 0 4px' }}>{value}</h2>
    <span style={{ color: positive ? '#10b981' : '#ef4444', fontSize: '13px' }}>
      {positive ? '↑' : '↓'} {change}
    </span>
  </div>
);

const stats: StatCardProps[] = [
  { title: 'Total Users',      value: '24,891', change: '12.5% from last month', positive: true },
  { title: 'Revenue',          value: '$84,320', change: '8.2% from last month',  positive: true },
  { title: 'Growth Rate',      value: '23.1%',  change: '2.1% from last month',  positive: true },
  { title: 'Active Sessions',  value: '1,429',  change: '3.8% from last hour',   positive: false },
];

const revenueData = [42, 58, 45, 72, 68, 85, 91, 76, 88, 95, 102, 110];
const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const Dashboard: React.FC = () => {
  const maxVal = Math.max(...revenueData);

  return (
    <div style={{ padding: '32px', background: '#f3f4f6', minHeight: '100vh' }}>
      <h1 style={{ fontSize: '24px', marginBottom: '24px' }}>Dashboard Overview</h1>

      <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginBottom: '32px' }}>
        {stats.map((s) => <StatCard key={s.title} {...s} />)}
      </div>

      <div style={{
        background: '#ffffff',
        borderRadius: '12px',
        padding: '24px',
        boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
      }}>
        <h3 style={{ marginTop: 0 }}>Monthly Revenue ($k)</h3>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', height: '200px' }}>
          {revenueData.map((val, i) => (
            <div key={months[i]} style={{ flex: 1, textAlign: 'center' }}>
              <div
                style={{
                  height: \`\${(val / maxVal) * 180}px\`,
                  background: 'linear-gradient(180deg, #6366f1, #818cf8)',
                  borderRadius: '6px 6px 0 0',
                  transition: 'height 0.3s ease',
                }}
                title={\`$\${val}k\`}
              />
              <span style={{ fontSize: '11px', color: '#6b7280' }}>{months[i]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default Dashboard;`,
          },
        ],
      },
    ],
  },

  // 4 — AI in Defense Applications
  {
    id: 'demo-conv-4',
    title: 'AI in Defense Applications',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-06T09:00:00Z',
    updated_at: '2026-03-06T09:01:05Z',
    messages: [
      {
        id: 'msg-4-1',
        role: 'user',
        content: 'Research the latest applications of AI in military defense',
        token_count: 12,
      },
      {
        id: 'msg-4-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 726,
        content: `# AI in Military Defense — 2025-2026 Landscape

## 1. Autonomous Surveillance & Reconnaissance

AI-powered ISR (Intelligence, Surveillance, and Reconnaissance) platforms have become a cornerstone of modern defense operations. The U.S. Air Force's **Project Maven** continues to evolve, using deep learning models to process full-motion video from drone feeds in near real-time, reducing the volume of imagery an analyst has to review by hand. The system now handles multi-spectral imagery — fusing thermal, SAR, and electro-optical data into unified threat assessments.

NATO allies have deployed **AUKUS-pillar-II** AI-enabled sensor fusion systems across the Indo-Pacific, capable of tracking maritime targets across thousands of square miles with minimal human oversight.

## 2. Predictive Maintenance & Logistics

Modern **Condition-Based Maintenance Plus (CBM+)** programs use machine learning to predict equipment failures before they occur. Vibration-analysis models trained on sensor telemetry are used to flag rotary-wing components before they fail. Similar systems now monitor naval propulsion plants and ground vehicle powertrains.

## 3. Cyber Defense & Threat Hunting

DARPA's **AI Cyber Challenge (AIxCC)** has accelerated the development of autonomous vulnerability discovery tools. The winning teams demonstrated AI systems that could find, patch, and verify fixes for zero-day vulnerabilities in critical infrastructure code within minutes. The NSA's Cybersecurity Directorate has integrated LLM-assisted threat hunting into its defensive operations, analyzing network logs at a scale impossible for human analysts alone.

## 4. Autonomous & Counter-Autonomous Systems

The Pentagon's **Replicator Initiative** aims to field thousands of small, AI-enabled autonomous platforms — air, sea, and subsurface — by 2026. These "attritable" drones use onboard AI for navigation, target identification, and swarm coordination without requiring continuous data links.

On the counter-UAS front, AI-driven detection systems using **computer vision and RF fingerprinting** can classify and track Group 1-3 UAS in cluttered environments, enabling kinetic and electronic countermeasures with sub-second reaction times.

## 5. Decision Support & Wargaming

The Joint Chiefs' **Project JADC2** (Joint All-Domain Command and Control) leverages AI to correlate data across all warfighting domains — air, land, sea, space, and cyber — and present commanders with recommended courses of action. AI-driven wargaming tools can simulate thousands of scenarios in hours, a process that previously took weeks.

## Risk Considerations

- **Algorithmic bias** in target identification remains an active concern.
- **Adversarial attacks** (e.g., adversarial patches on vehicles) can fool computer vision models.
- **Escalation risk** — autonomous systems may compress decision timelines beyond human ability to intervene.
- Defense **AI Ethics Principles** (2020) and the **Political Declaration on AI in the Military Domain** (2023) establish guardrails, but enforcement remains inconsistent.

---

**No sources.** This is a pre-written sample conversation, included to show how
RigRun lays out a long structured answer. It is not a researched document and
it cites nothing — the programmes named above are real, but nothing here has
been checked against a source and none of it should be relied on.`,
      },
    ],
  },

  // 5 — System Architecture Diagram
  {
    id: 'demo-conv-5',
    title: 'System Architecture Diagram',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-06T11:20:00Z',
    updated_at: '2026-03-06T11:20:18Z',
    messages: [
      {
        id: 'msg-5-1',
        role: 'user',
        content:
          'Create a system architecture diagram for a microservices e-commerce platform',
        token_count: 14,
      },
      {
        id: 'msg-5-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 310,
        content: `Here's a microservices architecture for an e-commerce platform:

\`\`\`mermaid
graph TB
    Client["🖥️ Web / Mobile Client"]
    CDN["CDN (CloudFront)"]
    Gateway["API Gateway<br/>Rate Limiting · Auth · Routing"]

    Client --> CDN --> Gateway

    subgraph Services
        Auth["Auth Service<br/>JWT · OAuth2"]
        Catalog["Catalog Service<br/>Products · Search"]
        Cart["Cart Service<br/>Sessions · Pricing"]
        Payment["Payment Service<br/>Stripe · Reconciliation"]
        Order["Order Service<br/>State Machine · Saga"]
        Shipping["Shipping Service<br/>Tracking · Rates"]
        Notify["Notification Service<br/>Email · Push · SMS"]
    end

    Gateway --> Auth
    Gateway --> Catalog
    Gateway --> Cart
    Gateway --> Payment
    Gateway --> Order
    Gateway --> Shipping

    subgraph Data Stores
        UserDB[("PostgreSQL<br/>Users & Auth")]
        CatalogDB[("PostgreSQL<br/>Products")]
        CartCache[("Redis<br/>Cart Sessions")]
        OrderDB[("PostgreSQL<br/>Orders")]
        SearchIdx[("Elasticsearch<br/>Product Search")]
    end

    Auth --> UserDB
    Catalog --> CatalogDB
    Catalog --> SearchIdx
    Cart --> CartCache
    Payment --> OrderDB
    Order --> OrderDB
    Shipping --> OrderDB

    subgraph Async
        MQ["Message Queue<br/>(RabbitMQ / Kafka)"]
    end

    Order --> MQ
    MQ --> Shipping
    MQ --> Notify
    MQ --> Payment
\`\`\`

## Key Design Decisions

- **API Gateway** handles cross-cutting concerns — authentication, rate limiting, request routing — so individual services stay focused.
- **Saga pattern** in the Order Service coordinates distributed transactions across Payment, Inventory, and Shipping without two-phase commit.
- **Event-driven communication** via the message queue decouples order lifecycle events from downstream consumers (notifications, shipping labels, analytics).
- **Redis** for cart sessions gives sub-millisecond reads; carts are ephemeral and don't need ACID guarantees.
- **Elasticsearch** mirrors the catalog for full-text product search without loading the primary database.`,
        artifacts: [
          {
            id: 'artifact-conv5-architecture',
            type: 'mermaid',
            title: 'E-Commerce Microservices Architecture',
            content: `graph TB
    Client["🖥️ Web / Mobile Client"]
    CDN["CDN (CloudFront)"]
    Gateway["API Gateway<br/>Rate Limiting · Auth · Routing"]

    Client --> CDN --> Gateway

    subgraph Services
        Auth["Auth Service<br/>JWT · OAuth2"]
        Catalog["Catalog Service<br/>Products · Search"]
        Cart["Cart Service<br/>Sessions · Pricing"]
        Payment["Payment Service<br/>Stripe · Reconciliation"]
        Order["Order Service<br/>State Machine · Saga"]
        Shipping["Shipping Service<br/>Tracking · Rates"]
        Notify["Notification Service<br/>Email · Push · SMS"]
    end

    Gateway --> Auth
    Gateway --> Catalog
    Gateway --> Cart
    Gateway --> Payment
    Gateway --> Order
    Gateway --> Shipping

    subgraph Data Stores
        UserDB[("PostgreSQL<br/>Users & Auth")]
        CatalogDB[("PostgreSQL<br/>Products")]
        CartCache[("Redis<br/>Cart Sessions")]
        OrderDB[("PostgreSQL<br/>Orders")]
        SearchIdx[("Elasticsearch<br/>Product Search")]
    end

    Auth --> UserDB
    Catalog --> CatalogDB
    Catalog --> SearchIdx
    Cart --> CartCache
    Payment --> OrderDB
    Order --> OrderDB
    Shipping --> OrderDB

    subgraph Async
        MQ["Message Queue<br/>(RabbitMQ / Kafka)"]
    end

    Order --> MQ
    MQ --> Shipping
    MQ --> Notify
    MQ --> Payment`,
          },
        ],
      },
    ],
  },

  // 6 — Project Proposal Draft
  {
    id: 'demo-conv-6',
    title: 'Project Proposal Draft',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-06T14:45:00Z',
    updated_at: '2026-03-06T14:45:52Z',
    messages: [
      {
        id: 'msg-6-1',
        role: 'user',
        content:
          'Write a project proposal for migrating our monolith to microservices',
        token_count: 14,
      },
      {
        id: 'msg-6-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 814,
        content: `# Project Proposal: Monolith-to-Microservices Migration

**Author:** Engineering Team Lead
**Date:** March 6, 2026
**Status:** Draft — Pending Stakeholder Review

---

## Executive Summary

Our flagship application has grown from a manageable Django monolith into a 420,000-line codebase serving 3.2M monthly active users. Deployment cycles have slowed to bi-weekly releases, incident blast radius affects the entire platform, and scaling individual features (e.g., search, payments) independently is impossible. This proposal outlines a phased migration to a microservices architecture that will **reduce deployment lead time by 70%**, enable **per-service horizontal scaling**, and improve system resilience.

## Problem Statement

| Issue | Impact |
|---|---|
| **Monolithic deployments** | A single bug in billing blocks all feature releases |
| **Scaling inefficiency** | Must scale the entire app to handle search traffic spikes |
| **Team coupling** | 8 teams contend on the same codebase; merge conflicts are daily |
| **Technology lock-in** | Entire stack must use Python/Django; can't adopt Go or Rust for hot paths |
| **MTTR** | Mean time to recovery is 47 minutes (target: <5 min) |

## Proposed Solution

Adopt a **Strangler Fig** migration pattern — incrementally extract bounded contexts from the monolith into independently deployable services while keeping the existing system running.

### Target Architecture

1. **API Gateway** (Kong) — routing, auth, rate limiting
2. **User Service** — authentication, profiles, permissions
3. **Catalog Service** — products, categories, search (Elasticsearch)
4. **Order Service** — order lifecycle, saga orchestration
5. **Payment Service** — Stripe integration, invoicing, reconciliation
6. **Notification Service** — email, push, SMS (event-driven)
7. **Analytics Service** — clickstream, reporting (ClickHouse)

Inter-service communication via **gRPC** (synchronous) and **Kafka** (asynchronous events).

## Timeline

| Phase | Duration | Deliverables |
|---|---|---|
| **Phase 1 — Foundation** | Weeks 1-6 | API Gateway, CI/CD pipelines, service mesh (Istio), observability stack (OpenTelemetry + Grafana) |
| **Phase 2 — Extract User & Auth** | Weeks 7-12 | User service with JWT auth, SSO migration, monolith routing to new service |
| **Phase 3 — Extract Catalog & Search** | Weeks 13-20 | Catalog service, Elasticsearch indexing, CDN integration |
| **Phase 4 — Extract Orders & Payments** | Weeks 21-30 | Order saga, payment service, dual-write reconciliation |
| **Phase 5 — Retire Monolith** | Weeks 31-36 | Traffic fully migrated, monolith decommissioned, retrospective |

## Risk Analysis

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Data consistency during migration | High | High | Dual-write with reconciliation jobs; feature flags for gradual cutover |
| Team skill gaps in distributed systems | Medium | High | Training budget ($40K); pair programming with external consultants |
| Performance regression | Medium | Medium | Load testing at each phase; canary deployments with automated rollback |
| Scope creep | High | Medium | Strict bounded contexts; dedicated product owner for migration backlog |

## Budget Estimate

| Category | Cost |
|---|---|
| Infrastructure (additional Kubernetes nodes) | $18,000/month |
| Observability tooling (Datadog/Grafana Cloud) | $6,500/month |
| External consulting (12 weeks) | $96,000 |
| Team training | $40,000 |
| **Total (9-month migration)** | **$356,500** |

## Success Metrics

- Deployment frequency: **daily** (from bi-weekly)
- Lead time for changes: **<4 hours** (from 2 weeks)
- MTTR: **<5 minutes** (from 47 minutes)
- Change failure rate: **<5%** (from 18%)

---

*Next steps: Schedule architecture review with VP Engineering and Security team. Target decision by March 20, 2026.*`,
      },
    ],
  },

  // 7 — Security Code Review
  {
    id: 'demo-conv-7',
    title: 'Security Code Review',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-07T08:10:00Z',
    updated_at: '2026-03-07T08:10:22Z',
    messages: [
      {
        id: 'msg-7-1',
        role: 'user',
        content:
          'Review this code for security vulnerabilities:\n```python\ndef login(username, password):\n    query = f"SELECT * FROM users WHERE username=\'{username}\' AND password=\'{password}\'"\n    result = db.execute(query)\n    if result:\n        return create_session(result[0])\n    return None\n```',
        token_count: 52,
      },
      {
        id: 'msg-7-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 498,
        content: `# Security Review — Critical Vulnerabilities Found

## 1. SQL Injection (CRITICAL)

The f-string directly interpolates user input into the SQL query. An attacker can bypass authentication entirely:

\`\`\`
username: ' OR 1=1 --
password: anything
\`\`\`

This produces: \`SELECT * FROM users WHERE username='' OR 1=1 --' AND password='anything'\` — which returns **all users**.

## 2. Plaintext Password Storage (CRITICAL)

Comparing \`password\` directly means passwords are stored in plaintext. A single database breach exposes every user's credentials.

## 3. No Rate Limiting (HIGH)

No throttling mechanism — an attacker can brute-force credentials with unlimited login attempts.

## 4. No Input Validation (MEDIUM)

No checks on input length, character set, or format. This widens the attack surface for injection and DoS via oversized payloads.

## 5. No Logging or Monitoring (MEDIUM)

Failed login attempts are silently discarded. There's no audit trail for incident response.

---

## Fixed Version

\`\`\`python
import bcrypt
import logging
from datetime import datetime, timedelta
from functools import lru_cache

logger = logging.getLogger(__name__)

# Simple in-memory rate limiter (use Redis in production)
_login_attempts: dict[str, list[datetime]] = {}
MAX_ATTEMPTS = 5
WINDOW = timedelta(minutes=15)

def _is_rate_limited(username: str) -> bool:
    now = datetime.now()
    attempts = _login_attempts.get(username, [])
    # Prune old attempts
    attempts = [t for t in attempts if now - t < WINDOW]
    _login_attempts[username] = attempts
    return len(attempts) >= MAX_ATTEMPTS

def _record_attempt(username: str) -> None:
    _login_attempts.setdefault(username, []).append(datetime.now())

def login(username: str, password: str):
    # Input validation
    if not username or not password:
        return None
    if len(username) > 128 or len(password) > 256:
        return None

    # Rate limiting
    if _is_rate_limited(username):
        logger.warning("Rate limited login attempt for user=%s", username)
        return None

    _record_attempt(username)

    # Parameterized query — prevents SQL injection
    result = db.execute(
        "SELECT * FROM users WHERE username = ?",
        (username,)
    )

    if not result:
        logger.info("Failed login: unknown user=%s", username)
        return None

    user = result[0]

    # bcrypt hash comparison — never store plaintext
    if not bcrypt.checkpw(password.encode(), user["password_hash"]):
        logger.info("Failed login: bad password for user=%s", username)
        return None

    logger.info("Successful login for user=%s", username)
    return create_session(user)
\`\`\`

**Key fixes:**
- **Parameterized queries** (\`?\` placeholders) eliminate SQL injection.
- **bcrypt** for password hashing — compare against stored hash, never plaintext.
- **Rate limiting** — 5 attempts per 15-minute window per username.
- **Input validation** — reject empty or oversized inputs.
- **Audit logging** — every attempt is recorded for monitoring.`,
      },
    ],
  },

  // 8 — Meet RigRun
  {
    id: 'demo-conv-8',
    title: 'Meet RigRun',
    model: SCRIPTED_MODEL,
    created_at: '2026-03-07T10:00:00Z',
    updated_at: '2026-03-07T10:00:06Z',
    messages: [
      {
        id: 'msg-8-1',
        role: 'user',
        content: 'Who are you?',
        token_count: 4,
      },
      {
        id: 'msg-8-2',
        role: 'assistant',
        model: SCRIPTED_MODEL,
        token_count: 142,
        content: `I'm **RigRun**, your local-first AI assistant. I run directly on your machine — your conversations, documents, and data never leave your hardware.

Here's what makes me different:

- **100% local** — no cloud, no telemetry, no data collection. Your prompts stay on your device.
- **Multiple models** — I can run Gemma 4, LLaMA, Mistral, DeepSeek, and other open-weight models through Ollama.
- **Intelligent routing** — I automatically pick the right model size for each query. Quick questions get a fast 4B model; complex reasoning tasks get routed to 14B or 30B.
- **Built for controlled environments** — encryption at rest support, an append-only audit log, and classification-aware routing; built with federal controls in mind; not assessed or certified.

Ask me anything — code, research, writing, analysis. Everything happens right here on your rig.`,
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Keyword-Matched Responses (for free typing)
// ---------------------------------------------------------------------------

export const DEMO_RESPONSES: DemoResponse[] = [
  // Greetings
  {
    keywords: ['hi', 'hello', 'hey', 'howdy', 'greetings', 'good morning', 'good afternoon'],
    model: SCRIPTED_MODEL,
    response: `Hey there! I'm **RigRun** — your local-first AI assistant. Everything runs on your hardware, so your data never leaves your machine.

I can help with:
- **Code generation** — write functions, debug, refactor
- **Research & analysis** — deep dives with citations
- **Writing** — drafts, proposals, documentation
- **Problem solving** — math, logic, architecture design

What would you like to work on?`,
  },

  // Code / Programming
  {
    keywords: ['code', 'programming', 'function', 'implement', 'program', 'script'],
    model: SCRIPTED_MODEL,
    response: `Here's a clean Fibonacci implementation with memoization in Python:

\`\`\`python
from functools import lru_cache

@lru_cache(maxsize=None)
def fibonacci(n: int) -> int:
    """Return the nth Fibonacci number (0-indexed)."""
    if n < 0:
        raise ValueError("n must be non-negative")
    if n <= 1:
        return n
    return fibonacci(n - 1) + fibonacci(n - 2)

# Usage
for i in range(10):
    print(f"F({i}) = {fibonacci(i)}")
# F(0) = 0, F(1) = 1, F(2) = 1, F(3) = 2, ...
\`\`\`

**Why memoization matters:** Without it, the naive recursive approach has O(2ⁿ) time complexity — \`fibonacci(50)\` would take *minutes*. With \`@lru_cache\`, each value is computed once, giving us O(n) time and O(n) space.

Want me to write it in a different language or use an iterative approach instead?`,
  },

  // Explain / What is
  {
    keywords: ['explain', 'what is', 'what are', 'how does', 'tell me about', 'describe'],
    model: SCRIPTED_MODEL,
    response: `# Machine Learning — A Quick Overview

**Machine learning** is a subset of artificial intelligence where systems learn patterns from data instead of following explicit rules.

## The Three Paradigms

1. **Supervised Learning** — You provide labeled examples (input → output), and the model learns the mapping. Examples: image classification, spam detection, price prediction.

2. **Unsupervised Learning** — No labels. The model finds hidden structure in data on its own. Examples: customer segmentation, anomaly detection, topic modeling.

3. **Reinforcement Learning** — An agent learns by trial and error, receiving rewards or penalties. Examples: game AI, robotics, recommendation systems.

## Key Concepts

| Term | Meaning |
|---|---|
| **Training** | Feeding data to adjust model parameters |
| **Inference** | Using a trained model to make predictions |
| **Overfitting** | Model memorizes training data, fails on new data |
| **Features** | Input variables the model uses to make decisions |

The field has exploded since 2017 with the **Transformer architecture**, which powers modern LLMs like the one you're talking to right now.`,
  },

  // Write / Draft / Essay
  {
    keywords: ['write', 'draft', 'essay', 'compose', 'article', 'blog'],
    model: SCRIPTED_MODEL,
    response: `## The Quiet Revolution in Climate Technology

The most consequential technological shift of the 2020s isn't happening in Silicon Valley — it's unfolding in battery factories in Nevada, wind farms off the coast of Scotland, and geothermal wells in Iceland. Climate technology has crossed the threshold from policy aspiration to economic inevitability.

Solar energy now costs less than **$20 per megawatt-hour** in optimal conditions — cheaper than any fossil fuel in history. Lithium iron phosphate batteries have halved in price since 2022, making grid-scale storage viable without government subsidies. And perhaps most importantly, the talent pipeline has shifted: more Stanford CS graduates now join climate startups than traditional big tech.

But the real story isn't cost curves — it's the **systems integration** challenge. A solar panel is simple. A grid that balances intermittent renewables, legacy natural gas peakers, nuclear baseload, and millions of distributed batteries while maintaining 99.97% uptime? That's an engineering problem worthy of the next generation's best minds.

The companies solving this integration layer — the unglamorous middleware of the energy transition — will define the next decade of infrastructure. The revolution won't be televised. It'll be metered.

---

*Want me to expand this into a full article, adjust the tone, or focus on a specific technology?*`,
  },

  // Math / Calculate
  {
    keywords: ['math', 'calculate', 'solve', 'equation', 'derivative', 'integral'],
    model: SCRIPTED_MODEL,
    response: `## Solving a Quadratic Equation

Let's solve: **2x² + 5x - 3 = 0**

### Using the Quadratic Formula

$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$

Where **a = 2**, **b = 5**, **c = -3**.

**Step 1: Calculate the discriminant**
$$\\Delta = b^2 - 4ac = 25 - 4(2)(-3) = 25 + 24 = 49$$

**Step 2: Take the square root**
$$\\sqrt{49} = 7$$

**Step 3: Apply the formula**
$$x = \\frac{-5 \\pm 7}{4}$$

**Step 4: Two solutions**
- $x_1 = \\frac{-5 + 7}{4} = \\frac{2}{4} = \\boxed{0.5}$
- $x_2 = \\frac{-5 - 7}{4} = \\frac{-12}{4} = \\boxed{-3}$

### Verification
- **x = 0.5:** 2(0.25) + 5(0.5) - 3 = 0.5 + 2.5 - 3 = **0** ✓
- **x = -3:** 2(9) + 5(-3) - 3 = 18 - 15 - 3 = **0** ✓`,
  },

  // Help / Capabilities
  {
    keywords: ['help', 'can you', 'what can', 'capabilities', 'features', 'able to'],
    model: SCRIPTED_MODEL,
    response: `# What I Can Do

I'm RigRun — a local-first AI assistant. Here's a quick rundown:

**Code & Engineering**
- Write, debug, and refactor code in any major language
- Review code for security vulnerabilities
- Design system architectures and create diagrams

**Research & Analysis**
- Deep-dive research with structured citations
- Data analysis and interpretation
- Compare technologies, frameworks, or approaches

**Writing & Communication**
- Draft proposals, reports, and documentation
- Edit and improve existing text
- Summarize long documents

**Problem Solving**
- Step-by-step math and logic problems
- Algorithm design and optimization
- Technical troubleshooting

**Privacy First** — everything runs locally on your machine. No cloud processing, no data collection.

Just type your question and I'll pick the right model for the job.`,
  },

  // Thanks
  {
    keywords: ['thanks', 'thank you', 'thx', 'appreciate', 'ty'],
    model: SCRIPTED_MODEL,
    response: `You're welcome! Let me know if there's anything else I can help with. I'm running locally on your machine, so feel free to ask anything — no usage limits, no data leaving your device.`,
  },

  // Joke
  {
    keywords: ['joke', 'funny', 'humor', 'laugh', 'amuse'],
    model: SCRIPTED_MODEL,
    response: `Why do programmers prefer dark mode?

Because **light attracts bugs**.

---

And a bonus one:

A SQL query walks into a bar, walks up to two tables, and asks...

*"Can I join you?"*

Want to hear more, or shall we get back to work? 😄`,
  },

  // Sort / Algorithm
  {
    keywords: ['sort', 'algorithm', 'quicksort', 'mergesort', 'binary search', 'data structure'],
    model: SCRIPTED_MODEL,
    response: `## Quicksort in TypeScript

\`\`\`typescript
function quicksort<T>(arr: T[], compare: (a: T, b: T) => number = (a, b) =>
  a < b ? -1 : a > b ? 1 : 0
): T[] {
  if (arr.length <= 1) return arr;

  const pivot = arr[Math.floor(arr.length / 2)];
  const left: T[] = [];
  const equal: T[] = [];
  const right: T[] = [];

  for (const item of arr) {
    const cmp = compare(item, pivot);
    if (cmp < 0) left.push(item);
    else if (cmp > 0) right.push(item);
    else equal.push(item);
  }

  return [...quicksort(left, compare), ...equal, ...quicksort(right, compare)];
}

// Usage
const numbers = [38, 27, 43, 3, 9, 82, 10];
console.log(quicksort(numbers));
// [3, 9, 10, 27, 38, 43, 82]

// Custom comparator — sort objects by age
const people = [
  { name: 'Alice', age: 30 },
  { name: 'Bob', age: 25 },
  { name: 'Charlie', age: 35 },
];
console.log(quicksort(people, (a, b) => a.age - b.age));
\`\`\`

### How It Works

1. **Pick a pivot** — we use the middle element to avoid worst-case behavior on sorted arrays.
2. **Partition** — split the array into elements less than, equal to, and greater than the pivot.
3. **Recurse** — sort left and right partitions, then concatenate.

### Complexity

| Case | Time | Space |
|---|---|---|
| **Best** | O(n log n) | O(log n) stack |
| **Average** | O(n log n) | O(log n) stack |
| **Worst** | O(n²) | O(n) stack |

The worst case occurs when the pivot is always the smallest or largest element (e.g., already-sorted input with first-element pivot). Our middle-element pivot avoids this in practice.

> **Note:** This is the functional variant that allocates new arrays. For in-place quicksort (better memory usage), use the Lomuto or Hoare partition scheme.`,
  },

  // Database / SQL
  {
    keywords: ['database', 'sql', 'query', 'join', 'select', 'postgres', 'mysql'],
    model: SCRIPTED_MODEL,
    response: `## SQL Query — Orders with Customer and Product Details

Here's a practical example using JOINs to pull a complete order report:

\`\`\`sql
SELECT
    o.id            AS order_id,
    c.name          AS customer_name,
    c.email         AS customer_email,
    p.name          AS product_name,
    oi.quantity,
    oi.unit_price,
    (oi.quantity * oi.unit_price) AS line_total,
    o.status,
    o.created_at
FROM orders o
    INNER JOIN customers c    ON c.id = o.customer_id
    INNER JOIN order_items oi ON oi.order_id = o.id
    INNER JOIN products p     ON p.id = oi.product_id
WHERE o.created_at >= NOW() - INTERVAL '30 days'
  AND o.status IN ('completed', 'shipped')
ORDER BY o.created_at DESC
LIMIT 100;
\`\`\`

### What Each JOIN Does

| JOIN | Purpose |
|---|---|
| \`orders → customers\` | Attaches customer name and email to each order |
| \`orders → order_items\` | Explodes each order into its individual line items |
| \`order_items → products\` | Resolves product IDs into human-readable names |

### Performance Tips

- **Index** \`orders.created_at\` and \`orders.status\` for the WHERE clause.
- **Index** all foreign keys (\`customer_id\`, \`order_id\`, \`product_id\`) — JOINs rely on them.
- Use \`EXPLAIN ANALYZE\` to verify the query plan uses index scans, not sequential scans.

Want me to add aggregation (total revenue per customer) or window functions?`,
  },

  // Security
  {
    keywords: ['security', 'vulnerability', 'hack', 'penetration', 'owasp', 'xss', 'injection'],
    model: SCRIPTED_MODEL,
    response: `# OWASP Top 10 — Quick Reference (2025)

The most critical web application security risks:

| # | Risk | One-Line Fix |
|---|---|---|
| 1 | **Broken Access Control** | Enforce server-side authorization on every endpoint |
| 2 | **Cryptographic Failures** | Use AES-256-GCM, bcrypt/scrypt, TLS 1.3 everywhere |
| 3 | **Injection** | Parameterized queries, never string-concatenate user input |
| 4 | **Insecure Design** | Threat model before you code, not after |
| 5 | **Security Misconfiguration** | Automate hardening; disable defaults, directory listings |
| 6 | **Vulnerable Components** | \`npm audit\` / \`pip audit\` in CI; Dependabot alerts on |
| 7 | **Auth & Session Failures** | MFA, secure session tokens, short-lived JWTs |
| 8 | **Data Integrity Failures** | Verify signatures on updates, CI/CD pipeline security |
| 9 | **Logging & Monitoring Gaps** | Centralized logging, alerting on auth failures |
| 10 | **SSRF** | Allowlist outbound URLs, block internal IP ranges |

### Quick Win Checklist

- [ ] All SQL uses parameterized queries
- [ ] Passwords hashed with bcrypt (cost >= 12)
- [ ] CORS configured to specific origins, not \`*\`
- [ ] HTTP security headers set (CSP, HSTS, X-Frame-Options)
- [ ] Rate limiting on auth endpoints
- [ ] Secrets in environment variables, not code

Want me to review a specific piece of code or dive deeper into any of these?`,
  },

  // Docker / Container
  {
    keywords: ['docker', 'container', 'kubernetes', 'k8s', 'devops', 'deploy', 'ci/cd'],
    model: SCRIPTED_MODEL,
    response: `## Multi-Stage Dockerfile — Production Node.js App

\`\`\`dockerfile
# Stage 1: Install dependencies
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --only=production

# Stage 2: Build
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 3: Production image
FROM node:22-alpine AS runtime
WORKDIR /app

# Security: run as non-root
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser

COPY --from=deps --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=build --chown=appuser:appgroup /app/dist ./dist
COPY --from=build --chown=appuser:appgroup /app/package.json ./

EXPOSE 3000
HEALTHCHECK --interval=30s CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "dist/server.js"]
\`\`\`

### Why Multi-Stage?

- **Smaller image** — final stage has production deps only, no devDependencies or source code.
- **Faster builds** — Docker caches each stage. Dependency changes don't invalidate the build stage.
- **Security** — non-root user, minimal attack surface, no build tools in production.

Typical result: **~150MB** final image vs. **~800MB** single-stage.`,
  },

  // Rust
  {
    keywords: ['rust', 'cargo', 'borrow', 'ownership', 'lifetime'],
    model: SCRIPTED_MODEL,
    response: `## Rust — Ownership & Borrowing in 60 Seconds

\`\`\`rust
fn main() {
    // Ownership: each value has exactly one owner
    let name = String::from("RigRun");

    // Move: ownership transfers, 'name' is no longer valid
    let greeting = format!("Hello, {}!", name);
    // println!("{}", name); // ← compile error: value moved

    // Borrowing: lend access without transferring ownership
    let data = vec![1, 2, 3, 4, 5];
    let sum = sum_slice(&data);       // immutable borrow
    println!("sum={sum}, data={data:?}"); // 'data' still valid

    // Mutable borrow: exclusive access
    let mut scores = vec![90, 85, 92];
    add_bonus(&mut scores, 5);
    println!("{scores:?}"); // [95, 90, 97]
}

fn sum_slice(items: &[i32]) -> i32 {
    items.iter().sum()
}

fn add_bonus(scores: &mut Vec<i32>, bonus: i32) {
    for score in scores.iter_mut() {
        *score += bonus;
    }
}
\`\`\`

### The Rules

1. Each value has **one owner** at a time.
2. You can have **either** one mutable reference **or** any number of immutable references — never both.
3. References must always be **valid** (no dangling pointers).

These rules are enforced **at compile time** — zero runtime cost, zero data races.`,
  },

  // HTML / Landing Page / Webpage
  {
    keywords: ['html', 'webpage', 'landing page', 'website', 'web page'],
    model: SCRIPTED_MODEL,
    response: `Here's a modern landing page with a hero section, features grid, and call-to-action:

The page uses a clean gradient hero, responsive feature cards, and a bold CTA section — all in vanilla HTML and CSS with no dependencies.

**Key features:**
- **Gradient hero** with bold typography and a CTA button
- **3-column feature grid** with icons and descriptions
- **Dark footer** with centered links
- **Fully responsive** — stacks on mobile via flexbox

Want me to add a pricing table, testimonials section, or contact form?`,
    artifacts: [
      {
      // ACCREDITATION-EXEMPT: a fictional marketing page for a fictional
      // company ("Acme"), used to demonstrate HTML artifact rendering. The
      // SOC 2 line is Acme copy inside the demo scenario; it says nothing
      // about RigRun.
        id: 'artifact-landing-page',
        type: 'html',
        title: 'Modern Landing Page',
        content: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Acme — Ship Faster</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1a1a2e; }
  .hero {
    background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 50%, #a78bfa 100%);
    color: white; text-align: center; padding: 100px 24px 80px;
  }
  .hero h1 { font-size: 3.5rem; font-weight: 800; margin-bottom: 16px; }
  .hero p { font-size: 1.25rem; opacity: 0.9; max-width: 600px; margin: 0 auto 32px; }
  .btn {
    display: inline-block; padding: 14px 32px; background: white; color: #6366f1;
    border-radius: 8px; font-weight: 700; font-size: 1rem; text-decoration: none;
    transition: transform 0.2s, box-shadow 0.2s;
  }
  .btn:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(0,0,0,0.2); }
  .features { display: flex; gap: 24px; padding: 80px 48px; max-width: 1100px; margin: 0 auto; flex-wrap: wrap; }
  .feature {
    flex: 1; min-width: 280px; background: #f8f9fa; border-radius: 12px; padding: 32px;
    text-align: center;
  }
  .feature .icon { font-size: 2.5rem; margin-bottom: 16px; }
  .feature h3 { font-size: 1.25rem; margin-bottom: 8px; }
  .feature p { color: #6b7280; line-height: 1.6; }
  .cta {
    background: #1a1a2e; color: white; text-align: center; padding: 64px 24px;
  }
  .cta h2 { font-size: 2rem; margin-bottom: 16px; }
  .cta .btn { background: #6366f1; color: white; }
</style>
</head>
<body>
  <section class="hero">
    <h1>Ship 10x Faster</h1>
    <p>The developer platform that turns ideas into production-ready apps in minutes, not months.</p>
    <a href="#" class="btn">Get Started Free</a>
  </section>
  <section class="features">
    <div class="feature">
      <div class="icon">⚡</div>
      <h3>Instant Deploy</h3>
      <p>Push to git and your app is live. Zero config, zero downtime deployments every time.</p>
    </div>
    <div class="feature">
      <div class="icon">🔒</div>
      <h3>Secure by Default</h3>
      <p>Automatic HTTPS, DDoS protection, and SOC 2 compliance built into every project.</p>
    </div>
    <div class="feature">
      <div class="icon">📊</div>
      <h3>Real-Time Analytics</h3>
      <p>Monitor performance, errors, and user behavior with dashboards that update in real time.</p>
    </div>
  </section>
  <section class="cta">
    <h2>Ready to build something great?</h2>
    <a href="#" class="btn">Start Building →</a>
  </section>
</body>
</html>`,
      },
    ],
  },

  // Dashboard / React Component
  {
    keywords: ['dashboard', 'react', 'component', 'ui'],
    model: SCRIPTED_MODEL,
    response: `Here's a polished analytics dashboard with stat cards, a bar chart, and a recent activity table — all built with inline styles, no libraries needed.

**Highlights:**
- **Four stat cards** with color-coded trend indicators
- **Bar chart** — pure CSS, scales proportionally
- **Activity table** with status badges
- **Responsive** — cards wrap on narrow screens

Drop in **Recharts** or **Nivo** when you need interactive tooltips and line/area charts.`,
    artifacts: [
      {
        id: 'artifact-react-dashboard',
        type: 'react-component',
        title: 'Analytics Dashboard',
        language: 'tsx',
        content: `import React from 'react';

const stats = [
  { title: 'Total Users', value: '24,891', change: '+12.5%', positive: true },
  { title: 'Revenue', value: '$84,320', change: '+8.2%', positive: true },
  { title: 'Growth Rate', value: '23.1%', change: '+2.1%', positive: true },
  { title: 'Active Sessions', value: '1,429', change: '-3.8%', positive: false },
];

const data = [42, 58, 45, 72, 68, 85, 91, 76, 88, 95, 102, 110];
const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

export default function Dashboard() {
  const max = Math.max(...data);
  return (
    <div style={{ padding: 32, background: '#f3f4f6', minHeight: '100vh', fontFamily: 'system-ui' }}>
      <h1 style={{ fontSize: 24, marginBottom: 24 }}>Analytics Dashboard</h1>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 32 }}>
        {stats.map(s => (
          <div key={s.title} style={{ flex: 1, minWidth: 200, background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
            <p style={{ color: '#6b7280', fontSize: 14, margin: 0 }}>{s.title}</p>
            <h2 style={{ fontSize: 28, margin: '8px 0 4px' }}>{s.value}</h2>
            <span style={{ color: s.positive ? '#10b981' : '#ef4444', fontSize: 13 }}>{s.change}</span>
          </div>
        ))}
      </div>
      <div style={{ background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
        <h3 style={{ marginTop: 0 }}>Monthly Revenue ($k)</h3>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, height: 200 }}>
          {data.map((v, i) => (
            <div key={months[i]} style={{ flex: 1, textAlign: 'center' }}>
              <div style={{ height: (v/max)*180, background: 'linear-gradient(180deg,#6366f1,#818cf8)', borderRadius: '6px 6px 0 0' }} title={'$'+v+'k'} />
              <span style={{ fontSize: 11, color: '#6b7280' }}>{months[i]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}`,
      },
    ],
  },

  // Diagram / Mermaid / Flowchart
  {
    keywords: ['diagram', 'mermaid', 'flowchart', 'architecture', 'sequence diagram'],
    model: SCRIPTED_MODEL,
    response: `Here's a CI/CD pipeline architecture diagram showing the complete flow from code commit to production deployment:

## Key Design Decisions

- **Parallel test stages** — unit, integration, and security scans run concurrently to minimize pipeline time
- **Manual approval gate** before production — prevents accidental deploys
- **Blue-green deployment** — zero-downtime rollout with instant rollback capability
- **Monitoring integration** — automated health checks trigger rollback if error rate exceeds threshold`,
    artifacts: [
      {
        id: 'artifact-cicd-diagram',
        type: 'mermaid',
        title: 'CI/CD Pipeline Architecture',
        content: `graph LR
    Dev["👨\u200D💻 Developer"]
    Git["Git Push"]
    CI["CI Server"]

    Dev --> Git --> CI

    subgraph "Build Stage"
        Lint["Lint & Format"]
        Build["Compile / Build"]
        SAST["SAST Scan"]
    end

    CI --> Lint --> Build --> SAST

    subgraph "Test Stage"
        Unit["Unit Tests"]
        Integration["Integration Tests"]
        E2E["E2E Tests"]
    end

    SAST --> Unit
    SAST --> Integration
    SAST --> E2E

    subgraph "Deploy Stage"
        Staging["Deploy to Staging"]
        Approval["Manual Approval"]
        Prod["Deploy to Production"]
    end

    Unit --> Staging
    Integration --> Staging
    E2E --> Staging
    Staging --> Approval --> Prod

    subgraph "Monitor"
        Health["Health Checks"]
        Alerts["Alert Rules"]
        Rollback["Auto-Rollback"]
    end

    Prod --> Health --> Alerts
    Alerts --> Rollback`,
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// matchResponse — keyword matching with fallback
// ---------------------------------------------------------------------------

const FALLBACK_RESPONSE: DemoResponse = {
  keywords: [],
  model: SCRIPTED_MODEL,
  response: `Great question! Let me put together a thorough response.

## Here's What I Can Tell You

RigRun processes everything **locally on your machine** using open-weight models. Here's a quick overview of how I approach problems:

1. **Understand the context** — I analyze your query to determine the right level of detail.
2. **Pick the right model** — Simple questions get a fast 4B model; complex reasoning triggers the 14B or 30B model automatically.
3. **Generate a structured response** — I use markdown formatting for clarity:
   - **Bold** for key concepts
   - \`code blocks\` for technical content
   - Tables for comparisons
   - Lists for step-by-step instructions

\`\`\`
No data leaves your machine.
No API keys required.
No usage limits.
\`\`\`

Try asking me to:
- Write or review code in any language
- Explain complex topics with analogies
- Draft proposals, reports, or documentation
- Solve math problems step-by-step
- Design system architectures

What would you like to explore?`,
};

/**
 * Match user input against keyword-based demo responses.
 * Returns the first matching DemoResponse, or a default fallback.
 */
export function matchResponse(userInput: string): DemoResponse {
  const lower = userInput.toLowerCase();

  for (const entry of DEMO_RESPONSES) {
    for (const keyword of entry.keywords) {
      if (lower.includes(keyword)) {
        return entry;
      }
    }
  }

  return FALLBACK_RESPONSE;
}
