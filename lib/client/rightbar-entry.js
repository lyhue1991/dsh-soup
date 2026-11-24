/** The frame width below which Harness presents the right Sidebar fullscreen. */
export var RIGHTBAR_FULLSCREEN_MAX = 768

/** Whether Harness's own rightbar entry is present and visually available. */
export function officialRightbarEntryVisible(doc) {
  try {
    var button = doc && typeof doc.querySelector === 'function'
      ? doc.querySelector('[data-sidebar-right-expand]') : null
    if (!button) return false
    var view = doc.defaultView
    var style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(button) : null
    var rect = button.getBoundingClientRect ? button.getBoundingClientRect() : null
    return (!style || (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'))
      && !!rect && rect.width > 0 && rect.height > 0
  } catch (err) {
    return false
  }
}

/** Whether the rendered explorer currently occupies the viewport. */
export function rightbarPanelIsVisible(panel, viewportWidth, viewportHeight) {
  try {
    if (!panel || typeof panel.getBoundingClientRect !== 'function') return false
    var ownerDocument = panel.ownerDocument
    var view = ownerDocument && ownerDocument.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      var style = view.getComputedStyle(panel)
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    }
    var rect = panel.getBoundingClientRect()
    var width = Number(viewportWidth) || (view && view.innerWidth) || 0
    var height = Number(viewportHeight) || (view && view.innerHeight) || 0
    return rect.width > 1 && rect.height > 1
      && rect.right > 0 && rect.bottom > 0
      && rect.left < width && rect.top < height
  } catch (err) {
    return false
  }
}

/**
 * Choose the layout report for opening the right Sidebar from its official
 * entry. Harness cannot retain a 300px track in a narrow frame; opening such a
 * frame as a normal track leaves the column at 0px while the entry is hidden.
 */
export function rightbarPresentationForTarget(target, fallbackWidth) {
  var width = Number(fallbackWidth) || 0
  try {
    var node = target
    while (node && node.nodeType === 1) {
      if (typeof node.querySelector === 'function' && node.querySelector('[data-rightbar-col]')) {
        var rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null
        if (rect && rect.width > 0) width = rect.width
        break
      }
      node = node.parentElement
    }
  } catch (err) {}
  var fullscreen = width > 0 && width < RIGHTBAR_FULLSCREEN_MAX
  return { track: !fullscreen, fullscreen: fullscreen, width: width }
}

if (typeof window !== 'undefined') {
  window.__DSH_SOUP_RIGHTBAR_ENTRY__ = { rightbarPresentationForTarget, rightbarPanelIsVisible, officialRightbarEntryVisible }
}
