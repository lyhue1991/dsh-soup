/**
 * Read the absolute destination exposed by a Harness file artifact card.
 *
 * Current delivered-file cards put the resolved path in the preview button's
 * `title`. Changed-files cards instead point `aria-describedby` at a hidden
 * absolute-path label. Both gestures belong to dsh-soup when it owns previews.
 */
export function filePathFromArtifactCardTarget(target) {
  try {
    var presented = target && typeof target.closest === 'function'
      ? target.closest('[data-presented-file]')
      : null
    var presentedButton = presented && typeof presented.querySelector === 'function'
      ? presented.querySelector('button[title]')
      : null
    var presentedPath = presentedButton && typeof presentedButton.getAttribute === 'function'
      ? String(presentedButton.getAttribute('title') || '').trim()
      : ''
    if (isAbsolutePath(presentedPath)) return presentedPath

    var changed = target && typeof target.closest === 'function'
      ? target.closest('[data-changed-files]')
      : null
    var changedButton = target && typeof target.closest === 'function'
      ? target.closest('button[aria-describedby]')
      : null
    var describedBy = changedButton && changed && changed.contains(changedButton)
      ? changedButton.getAttribute('aria-describedby')
      : ''
    var ownerDocument = changed && changed.ownerDocument
    var pathNode = describedBy && ownerDocument && typeof ownerDocument.getElementById === 'function'
      ? ownerDocument.getElementById(describedBy)
      : null
    var changedPath = pathNode && typeof pathNode.textContent === 'string'
      ? pathNode.textContent.trim()
      : ''
    if (isAbsolutePath(changedPath)) return changedPath
  } catch (err) {}
  return null
}

function isAbsolutePath(path) {
  return /^\/(?!\/)/.test(path) || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\/.test(path)
}

if (typeof window !== 'undefined') {
  window.__DSH_SOUP_FILE_CARD_BRIDGE__ = { filePathFromArtifactCardTarget }
}
