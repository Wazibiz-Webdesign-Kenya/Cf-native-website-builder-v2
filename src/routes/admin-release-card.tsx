// The Release panel on an edited copy's page: Approve, then Publish, and Take
// offline. Each asks the operator to type the site's name.

import type { ReleaseStatus } from "../domain/person-release";
import { MIN_REASON_CHARS } from "../domain/person-release";

export interface ReleaseCardProps {
  siteId: string;
  buildVersionId: string;
  manifestHash: string;
  businessName: string;
  siteUrl: string | null;
  status: ReleaseStatus;
}

function NameField(props: { id: string; name: string }) {
  return (
    <>
      <label for={props.id}>
        To confirm, type the site name: <strong>{props.name}</strong>
      </label>
      <input id={props.id} autocomplete="off" />
    </>
  );
}

export function ReleaseCard(props: ReleaseCardProps) {
  const { status } = props;
  return (
    <div class="card" id="release" data-site={props.siteId} data-version={props.buildVersionId} data-hash={props.manifestHash}>
      <h2>Release</h2>
      <div id="release-flash" class="flash" style={{ display: "none" }} aria-live="polite" />
      {!status.approval ? (
        <>
          <h3>Step 1: Approve</h3>
          <p class="muted">
            Approving accepts exactly this checked preview. It does not put anything online. It has no AI score, so say why
            you are satisfied.
          </p>
          <label for="approve-reason">Reason (at least {MIN_REASON_CHARS} characters)</label>
          <input id="approve-reason" autocomplete="off" />
          <NameField id="approve-name" name={props.businessName} />
          <div class="actions">
            <button type="button" id="approve-btn" onclick="releaseAction('approve')">
              Approve this version
            </button>
          </div>
        </>
      ) : (
        <p>
          <span class="badge ready">Approved</span>{" "}
          <span class="muted">
            by {status.approval.approvedBy ?? "an operator"} on {status.approval.approvedAt.slice(0, 16).replace("T", " ")}
          </span>
        </p>
      )}
      {status.approval && !status.live ? (
        <>
          <h3>Step 2: Publish</h3>
          <p class="muted">
            This puts the approved version online at <strong>{props.siteUrl ?? "its site address"}</strong>.
            {status.sitePublished ? " It replaces the version that is online now." : ""}
          </p>
          <label class="note-include" for="owner-agreed">
            <input type="checkbox" class="note-select" id="owner-agreed" /> The business owner has agreed to this site being
            public. Leave unticked for pitch mode: the address works, and search engines are asked not to list it.
          </label>
          <NameField id="publish-name" name={props.businessName} />
          <div class="actions">
            <button type="button" id="publish-btn" onclick="releaseAction('publish')">
              Publish
            </button>
          </div>
        </>
      ) : null}
      {status.live ? (
        <>
          <p>
            <span class="badge ready">Published</span>{" "}
            {props.siteUrl ? (
              <a href={props.siteUrl} target="_blank" rel="noreferrer">
                {props.siteUrl}
              </a>
            ) : null}
          </p>
          <p class="muted">
            {status.searchListing === "HIDDEN"
              ? "Pitch mode: search engines are asked not to list it. Anyone with the address can open it."
              : "Search engines may list this site."}
          </p>
          {status.searchListing === "HIDDEN" ? (
            <>
              <h3>The owner has agreed</h3>
              <input type="checkbox" class="hidden" id="owner-agreed" checked />
              <NameField id="publish-name" name={props.businessName} />
              <div class="actions">
                <button type="button" class="secondary" id="publish-btn" onclick="releaseAction('publish')">
                  Allow search engines to list it
                </button>
              </div>
            </>
          ) : null}
        </>
      ) : null}
      {status.live ? (
        <>
          <h3>Take offline</h3>
          <p class="muted">The address stops showing the site at once. You can publish it again.</p>
          <NameField id="offline-name" name={props.businessName} />
          <div class="actions">
            <button type="button" class="danger" id="take-offline-btn" onclick="releaseAction('take-offline')">
              Take offline
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

// Static script: every value is read from the page, none is written into it.
export const RELEASE_SCRIPT = `
async function releaseAction(action) {
  var card = document.getElementById('release');
  var box = document.getElementById('release-flash');
  var button = document.getElementById(action + '-btn');
  var nameField = document.getElementById((action === 'take-offline' ? 'offline' : action) + '-name');
  var reason = document.getElementById('approve-reason');
  var agreed = document.getElementById('owner-agreed');
  button.disabled = true;
  box.className = 'flash'; box.style.display = 'block'; box.textContent = 'Working…';
  try {
    var response = await fetch('/api/admin/sites/' + card.dataset.site + '/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buildVersionId: card.dataset.version, artifactManifestHash: card.dataset.hash,
        typedName: nameField ? nameField.value : '', reason: reason ? reason.value : '', ownerAgreed: !!(agreed && agreed.checked) })
    });
    var result = await response.json().catch(function () { return null; });
    if (!response.ok) {
      box.className = 'flash error';
      box.textContent = 'Not done: ' + ((result && result.error && (result.error.message || result.error)) || response.status);
      button.disabled = false;
      return;
    }
    location.reload();
  } catch (e) {
    box.className = 'flash error';
    box.textContent = 'The connection ended: ' + e.message + '. Reload this page to see what happened.';
    button.disabled = false;
  }
}
`;
