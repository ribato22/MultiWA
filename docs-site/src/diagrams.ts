/**
 * Browser code for the Mermaid diagrams.
 *
 * Pointing at a box in a diagram picks out the lines that touch it; src/css/mermaid.css draws the
 * mw-linked and mw-faded states. Flowcharts and ER diagrams only: Mermaid names each of their lines after
 * the boxes at its two ends (L_api_engines_0, id_entity-Profile-4_entity-Message-9_7).
 */
import ExecutionEnvironment from '@docusaurus/ExecutionEnvironment';

function mark(node: Element, on: boolean): void {
  const svg = node.closest('svg');
  if (!svg) return;
  // A box's id is the diagram's id, then flowchart-api-2 or entity-Profile-4. Flowchart lines use the bare
  // name ("api"); ER lines use the whole entity id.
  const key = node.id.slice(svg.id.length + 1);
  const name = key.startsWith('flowchart-') ? key.slice('flowchart-'.length).replace(/-\d+$/, '') : key;
  svg.querySelectorAll('[data-edge="true"]').forEach((line) => {
    const id = line.getAttribute('data-id') ?? '';
    const linked = id.includes(`_${name}_`);
    line.classList.toggle('mw-linked', on && linked);
    line.classList.toggle('mw-faded', on && !linked);
    svg.querySelector(`.edgeLabel .label[data-id="${CSS.escape(id)}"]`)?.classList.toggle('mw-faded', on && !linked);
  });
}

if (ExecutionEnvironment.canUseDOM) {
  let current: Element | null = null;
  let transitions: Promise<unknown> | undefined;
  document.addEventListener('pointerover', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // Mermaid's flowchart tooltips call selection.transition() each time the pointer leaves a box. d3 gains
    // that method only when d3-transition runs, and webpack drops it from Mermaid's import of d3, which says
    // it has no side effects. Loading it as the pointer enters a diagram's panel keeps it off other pages.
    if (target?.closest('.docusaurus-mermaid-container')) transitions ??= import('d3-transition');
    const node = target?.closest('.docusaurus-mermaid-container .node') ?? null;
    if (node === current) return;
    if (current) mark(current, false);
    current = node;
    if (node) mark(node, true);
  });
}
