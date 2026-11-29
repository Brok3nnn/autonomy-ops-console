// Incident Handling: one strip per vehicle in Emergency or Warning state
// (Emergency first), with an expandable panel of incident data and actions.

import { CITY_NODES } from "../config.js";
import { el, patchHtml } from "../dom.js";
import { pushEvent } from "../feed.js";
import {
  escapeHtml,
  formatCityName,
  formatCorridorLabel,
  formatMinutesSeconds,
} from "../lib/format.js";
import { getPointAtDistance, haversineMeters } from "../lib/geo.js";
import { randomInt } from "../lib/random.js";
import { incidentVehicles } from "../lib/vehicle-state.js";
import { state } from "../state.js";
import { showEmergencyNotice } from "../ui.js";

/** vehicle id -> when its current emergency started (ms), for the strip timer. */
const emergencyStartedAt = new Map();
/** vehicle id -> simulated number of occupants, fixed per vehicle. */
const occupants = new Map();

const ALERT_LABELS = { none: "None", warn: "Warning", critical: "Critical" };

function nearestCityId(point) {
  let best = null;
  for (const [cityId, cityPoint] of Object.entries(CITY_NODES)) {
    const distance = haversineMeters(point, cityPoint);
    if (!best || distance < best.distance) best = { cityId, distance };
  }
  return best?.cityId;
}

/** Time since the vehicle stopped as "MM:SS". */
function stoppedFor(vehicle, nowMs) {
  if (!emergencyStartedAt.has(vehicle.id)) {
    // Emergencies found on first render get a plausible head start of up to a minute.
    emergencyStartedAt.set(vehicle.id, nowMs - randomInt(0, 60000));
  }
  return formatMinutesSeconds((nowMs - emergencyStartedAt.get(vehicle.id)) / 1000);
}

function dataRow(key, value, isAlert = false) {
  return `<div class="data-panel-row"><span class="data-key">${key}</span><span class="data-val ${isAlert ? "alert" : ""}">${escapeHtml(value)}</span></div>`;
}

function renderDetails(vehicle, isEmergency) {
  const corridor = state.corridors[vehicle.corridorId];
  const point = corridor ? getPointAtDistance(corridor, vehicle.offsetMeters) : null;
  if (!occupants.has(vehicle.id)) occupants.set(vehicle.id, randomInt(1, 4));

  return `
    <div class="strip-console">
      <div class="console-pane">
        <span class="pane-label">Incident</span>
        <div class="data-panel-grid">
          ${dataRow("Route", corridor ? formatCorridorLabel(corridor) : "Unknown")}
          ${dataRow("Nearest city", point ? formatCityName(nearestCityId(point)) : "-")}
          ${dataRow("Vehicle ID", vehicle.id)}
          ${dataRow("Severity", isEmergency ? "Emergency" : "Warning", isEmergency)}
        </div>
      </div>
      <div class="console-pane">
        <span class="pane-label">Vehicle state</span>
        <div class="data-panel-grid">
          ${dataRow("Motion", isEmergency ? "Stopped, operator release needed" : "Driving", isEmergency)}
          ${dataRow("Telemetry alert", ALERT_LABELS[vehicle.alert] ?? vehicle.alert, vehicle.alert === "critical")}
          ${dataRow("Occupants", String(occupants.get(vehicle.id)))}
          ${dataRow("Speed", `${Math.round(vehicle.currentSpeedKmh)} km/h`)}
        </div>
      </div>
      <div class="console-pane">
        <span class="pane-label">Actions</span>
        <div class="action-list">
          <button type="button" class="simple-action-btn" data-incident-action="logs">[ Request diagnostic log ]</button>
          ${isEmergency ? '<button type="button" class="simple-action-btn priority" data-incident-action="dispatch">[ Authorize dispatch ]</button>' : ""}
          <button type="button" class="simple-action-btn" data-incident-action="close">[ Close ]</button>
        </div>
      </div>
    </div>`;
}

function renderStrip(vehicle, nowMs) {
  const isEmergency = vehicle.health === "critical";
  const isExpanded = state.incidents.expandedVehicleId === vehicle.id;
  const sparkline = isEmergency
    ? '<path d="M0,5 L30,5 L40,18 L60,18 L65,22 L100,22" fill="none" stroke="#ff4b5c" stroke-width="2" vector-effect="non-scaling-stroke"></path>'
    : '<path d="M0,12 L20,9 L35,15 L50,8 L65,14 L80,10 L100,13" fill="none" stroke="#f6b23f" stroke-width="2" vector-effect="non-scaling-stroke"></path>';
  let cause = "TELEMETRY ALERT";
  if (isEmergency) cause = "OPERATOR RELEASE NEEDED";
  else if (vehicle.alert === "none") cause = "ON BLOCKED ROAD";

  return `
    <li class="flight-strip-item ${isEmergency ? "is-critical" : "is-warn"}" data-vehicle-id="${escapeHtml(vehicle.id)}">
      <div class="strip-main-row" data-incident-action="toggle" role="button" tabindex="0" aria-expanded="${isExpanded}">
        <div class="strip-id-block">
          <div class="live-dot"></div>
          <div class="strip-id-box">${escapeHtml(vehicle.id)}</div>
        </div>
        <div class="strip-sparkline">
          <svg width="100%" height="24" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">${sparkline}</svg>
        </div>
        <div class="strip-waterfall">
          <div class="waterfall-dot"></div>
          <div class="waterfall-line"></div>
          <span>${isEmergency ? "STOPPED" : "DRIVING"}</span>
          <div class="waterfall-line"></div>
          <div class="waterfall-dot"></div>
          <div class="waterfall-line"></div>
          <span>${cause}</span>
          <div class="waterfall-line"></div>
          <div class="waterfall-dot"></div>
        </div>
        <div class="strip-timer">${isEmergency ? stoppedFor(vehicle, nowMs) : "WARNING"}</div>
      </div>
      ${isExpanded ? renderDetails(vehicle, isEmergency) : ""}
    </li>`;
}

export function renderIncidentsBoard() {
  const vehicles = incidentVehicles(state.vehicles);
  const stopped = new Set(
    vehicles.filter((vehicle) => vehicle.health === "critical").map((vehicle) => vehicle.id),
  );
  for (const vehicleId of emergencyStartedAt.keys()) {
    if (!stopped.has(vehicleId)) emergencyStartedAt.delete(vehicleId);
  }

  const nowMs = Date.now();
  patchHtml(
    el.incidentList,
    vehicles.length > 0
      ? vehicles.map((vehicle) => renderStrip(vehicle, nowMs)).join("")
      : '<li class="mono incident-empty">No vehicle is in Emergency or Warning state.</li>',
  );
}

/** @param {{ onChange: () => void }} actions  called after anything that needs a re-render */
export function bindIncidents({ onChange }) {
  const handle = (target) => {
    const action = target.closest("[data-incident-action]")?.dataset.incidentAction;
    const vehicleId = target.closest("[data-vehicle-id]")?.dataset.vehicleId;
    if (!action || !vehicleId) return;

    if (action === "toggle") {
      state.incidents.expandedVehicleId =
        state.incidents.expandedVehicleId === vehicleId ? null : vehicleId;
    } else if (action === "logs") {
      const message = `${vehicleId}: Diagnostic log requested.`;
      pushEvent(message, "info");
      showEmergencyNotice(message);
    } else if (action === "dispatch") {
      const message = `${vehicleId}: Roadside dispatch authorized.`;
      pushEvent(message, "info");
      showEmergencyNotice(message);
      state.incidents.expandedVehicleId = null;
    } else if (action === "close") {
      state.incidents.expandedVehicleId = null;
    }
    onChange();
  };

  el.incidentList.addEventListener("click", (event) => handle(event.target));
  el.incidentList.addEventListener("keydown", (event) => {
    if (
      (event.key === "Enter" || event.key === " ") &&
      event.target.matches("[data-incident-action='toggle']")
    ) {
      event.preventDefault();
      handle(event.target);
    }
  });
}
