// References to the static elements of index.html. Looked up once; a missing
// element is a programming error, so it fails loudly at start-up. Also the
// helper the views use to re-render without replacing elements.

function byId(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id} in index.html`);
  return element;
}

export const el = {
  navItems: Array.from(document.querySelectorAll(".nav-item")),

  // Left rail
  emergencyList: byId("emergencyList"),

  // Map stage
  map: byId("map"),
  vehicleCount: byId("vehicleCount"),
  criticalCount: byId("criticalCount"),
  emergencyNotice: byId("emergencyNotice"),
  mapEmergencyCard: byId("mapEmergencyCard"),
  mapEmergencyTitle: byId("mapEmergencyTitle"),
  mapEmergencyDescription: byId("mapEmergencyDescription"),
  mapEmergencyMeta: byId("mapEmergencyMeta"),
  approvalMapCard: byId("approvalMapCard"),
  approvalMapTitle: byId("approvalMapTitle"),
  approvalMapMeta: byId("approvalMapMeta"),
  approvalMapSignal: byId("approvalMapSignal"),
  approvalMapSeverity: byId("approvalMapSeverity"),
  approvalMapType: byId("approvalMapType"),
  approvalMapSpan: byId("approvalMapSpan"),
  approvalMapAge: byId("approvalMapAge"),
  approvalMapAction: byId("approvalMapAction"),
  approvalMapSource: byId("approvalMapSource"),

  // Standalone views
  viewIncidents: byId("viewIncidents"),
  incidentList: byId("incidentList"),
  viewTransmission: byId("viewTransmission"),
  txNodeGrid: byId("txNodeGrid"),
  txNodeInspector: byId("txNodeInspector"),

  // Right rail: Area Approval
  approvalSidebar: byId("approvalSidebar"),
  approvalSegmentName: byId("approvalSegmentName"),
  approvalSegmentBadge: byId("approvalSegmentBadge"),
  approvalSegmentMeta: byId("approvalSegmentMeta"),
  approvalEmptyState: byId("approvalEmptyState"),
  approvalSegmentPanel: byId("approvalSegmentPanel"),
  approvalSegmentWhy: byId("approvalSegmentWhy"),
  approvalSignalsBlock: byId("approvalSignalsBlock"),
  approvalSignalList: byId("approvalSignalList"),

  // Right rail: Live Operations
  vehicleInspector: byId("vehicleInspector"),
  vehicleInspectorEmpty: byId("vehicleInspectorEmpty"),
  dangerIndexes: byId("dangerIndexes"),
  dangerChart: byId("dangerChart"),
  kpis: byId("kpis"),
};

/**
 * Makes `container` show `html` while keeping the elements that are already
 * there. The views re-render on timers; assigning innerHTML would replace
 * every element each time and take the keyboard focus away from the card or
 * button a user is on.
 *
 * Children are compared by position: a node is kept and updated when the new
 * node has the same type and tag, and replaced otherwise.
 */
export function patchHtml(container, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  patchChildren(container, template.content);
}

function patchChildren(current, next) {
  const currentNodes = [...current.childNodes];
  const nextNodes = [...next.childNodes];
  nextNodes.forEach((nextNode, index) => {
    const node = currentNodes[index];
    if (!node) {
      current.appendChild(nextNode);
    } else if (node.nodeType !== nextNode.nodeType || node.nodeName !== nextNode.nodeName) {
      node.replaceWith(nextNode);
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      patchAttributes(node, nextNode);
      patchChildren(node, nextNode);
    } else if (node.nodeValue !== nextNode.nodeValue) {
      node.nodeValue = nextNode.nodeValue;
    }
  });
  for (const surplus of currentNodes.slice(nextNodes.length)) surplus.remove();
}

function patchAttributes(node, next) {
  for (const { name } of [...node.attributes]) {
    if (!next.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const { name, value } of next.attributes) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
}
