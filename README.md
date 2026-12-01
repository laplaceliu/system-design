# System Design Dialogues

Realistic English **System Design Interview** tutorials structured as 1-on-1 mock interview conversations—complete with iterative whiteboards, coach commentary, a self-practice mode, and a structured post-interview summary.

## Highlights

- **Dialogue-First Format**: Learn how to clarify ambiguity, drive back-of-the-envelope estimations, articulate trade-offs, and handle tough follow-ups in natural interview English.
- **Iterative Whiteboards**: Architectures evolve step by step (`v1 → v2 → v3`) using Mermaid diagrams as constraints tighten.
- **Self-Practice Mode**: Hide the candidate's replies on any interview page so you can answer the interviewer's prompts out loud before checking the sample response.
- **Post-Interview Summary**: Every mock interview concludes with a Final Architecture Overview, Key Trade-offs Matrix, Reusable Patterns, Common Red Flags, and Useful English Phrases.

## Local Development

```bash
npm install
npm run docs:dev
```

Build the static site:

```bash
npm run docs:build
npm run docs:preview
```

## GitHub Pages Deployment

This repository includes `.github/workflows/deploy.yml`, which automatically builds and deploys the VitePress site to GitHub Pages whenever changes are pushed to `main`.

To enable GitHub Pages on GitHub:
1. Open **Settings → Pages** in this repository.
2. Under **Build and deployment → Source**, select **GitHub Actions**.
3. Push to `main` to trigger the first deployment at `https://laplaceliu.github.io/system-design/`.
