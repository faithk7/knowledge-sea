window.addEventListener("message", async (event) => {
  if (event.source !== window.parent || !Array.isArray(event.data?.sources)) return;
  const { sources, maxSize } = event.data;
  const diagrams = [];
  if (window.mermaid) {
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "neutral",
      suppressErrorRendering: true, maxTextSize: maxSize, maxEdges: 40,
      flowchart: { useMaxWidth: false }, sequence: { useMaxWidth: false },
      state: { useMaxWidth: false }, er: { useMaxWidth: false },
    });
    for (const [index, source] of sources.entries()) {
      try {
        const { svg } = await mermaid.render(`article-diagram-${index}`, source);
        diagrams.push(svg);
      } catch {
        diagrams.push(null);
      }
    }
  }
  window.parent.postMessage(diagrams, "*");
});
