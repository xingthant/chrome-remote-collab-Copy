"use strict";

(() => {
  const ALLOWED_ORIGINS = new Set([
    "https://adm.johcvy.cc",
    "https://admin888.mx536.com"
  ]);
  const INSTALLED_FLAG = "__chromeRemoteCollabContentInstalled";
  const FIELD_SELECTOR = "input,textarea,select";

  if (!ALLOWED_ORIGINS.has(location.origin)) {
    throw new Error("Remote control is not permitted on this origin.");
  }

  if (globalThis[INSTALLED_FLAG]) return;
  globalThis[INSTALLED_FLAG] = true;

  let remoteInputTarget = null;

  function getRole(element) {
    const explicitRole = element.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicitRole) return explicitRole;

    switch (element.tagName) {
      case "A":
        return element.hasAttribute("href") ? "link" : null;
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "INPUT":
        switch ((element.getAttribute("type") || "text").toLowerCase()) {
          case "button":
          case "submit":
          case "reset":
          case "image":
            return "button";
          case "checkbox":
            return "checkbox";
          case "radio":
            return "radio";
          case "range":
            return "slider";
          case "number":
            return "spinbutton";
          case "search":
            return "searchbox";
          case "hidden":
            return null;
          default:
            return "textbox";
        }
      case "SELECT":
        return element.multiple || element.size > 1 ? "listbox" : "combobox";
      case "TEXTAREA":
        return "textbox";
      case "OPTION":
        return "option";
      default:
        return null;
    }
  }

  function describeElement(element) {
    const style = getComputedStyle(element);
    const role = getRole(element);
    const interactiveSelector = [
      "a[href]",
      "button",
      "input:not([type='hidden'])",
      "select",
      "textarea",
      "summary",
      "[role='button']",
      "[role='link']",
      "[role='checkbox']",
      "[role='radio']",
      "[role='switch']",
      "[role='tab']",
      "[role='menuitem']",
      "[role='option']",
      "[tabindex]:not([tabindex='-1'])",
      "[onclick]"
    ].join(",");
    const semanticInteractive = element.matches(interactiveSelector);
    const rect = element.getBoundingClientRect();

    return {
      tagName: element.tagName,
      role,
      appearsInteractive:
        semanticInteractive || style.cursor === "pointer",
      interactionClue: semanticInteractive
        ? "semantic, role, tabindex, or onclick attribute"
        : style.cursor === "pointer"
          ? "pointer cursor"
          : null,
      cursor: style.cursor,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    };
  }

  function getFieldVisibility(field) {
    const style = getComputedStyle(field);
    const rect = field.getBoundingClientRect();
    return !(
      field.hidden ||
      field.type === "hidden" ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number.parseFloat(style.opacity) === 0 ||
      rect.width <= 0 ||
      rect.height <= 0
    );
  }

  function describeField(field, hitElement) {
    const hitByField =
      field === hitElement ||
      field.contains(hitElement) ||
      hitElement.closest("label")?.control === field;
    const type = field.tagName === "INPUT"
      ? (field.getAttribute("type") || "text").toLowerCase()
      : field.tagName.toLowerCase();
    const visible = getFieldVisibility(field);
    const disabled = field.matches(":disabled");
    const readOnly = "readOnly" in field && field.readOnly;

    return {
      hit: hitByField,
      type,
      disabled,
      readOnly,
      hidden: !visible,
      covered: visible && !hitByField
    };
  }

  function getFieldAtPoint(elements, x, y) {
    for (const candidate of elements) {
      if (candidate.matches(FIELD_SELECTOR)) return candidate;
      const field = candidate.closest(FIELD_SELECTOR);
      if (field) return field;
      const labelControl = candidate.closest("label")?.control;
      if (labelControl?.matches(FIELD_SELECTOR)) return labelControl;
    }

    for (const field of document.querySelectorAll(FIELD_SELECTOR)) {
      if (getFieldVisibility(field)) continue;
      const rect = field.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        x >= rect.left &&
        x < rect.right &&
        y >= rect.top &&
        y < rect.bottom
      ) {
        return field;
      }
    }

    return null;
  }

  function getScrollContainer(start, axis, delta) {
    for (
      let candidate = start;
      candidate && candidate !== document.documentElement;
      candidate = candidate.parentElement
    ) {
      const style = getComputedStyle(candidate);
      const isScrollable = axis === "y"
        ? /auto|scroll|overlay/.test(style.overflowY) &&
          candidate.scrollHeight > candidate.clientHeight
        : /auto|scroll|overlay/.test(style.overflowX) &&
          candidate.scrollWidth > candidate.clientWidth;
      if (!isScrollable) continue;

      const position = axis === "y" ? candidate.scrollTop : candidate.scrollLeft;
      const maximum = axis === "y"
        ? candidate.scrollHeight - candidate.clientHeight
        : candidate.scrollWidth - candidate.clientWidth;
      if ((delta > 0 && position < maximum) || (delta < 0 && position > 0)) {
        return candidate;
      }
    }
    return null;
  }

  function applyScroll(target, axis, delta) {
    const before = target
      ? (axis === "y" ? target.scrollTop : target.scrollLeft)
      : (axis === "y" ? window.scrollY : window.scrollX);
    const amount = delta * (axis === "y" ? window.innerHeight : window.innerWidth);

    if (target) {
      target.scrollBy({
        left: axis === "x" ? amount : 0,
        top: axis === "y" ? amount : 0,
        behavior: "instant"
      });
    } else {
      window.scrollBy({
        left: axis === "x" ? amount : 0,
        top: axis === "y" ? amount : 0,
        behavior: "instant"
      });
    }

    const after = target
      ? (axis === "y" ? target.scrollTop : target.scrollLeft)
      : (axis === "y" ? window.scrollY : window.scrollX);
    return {
      target: target ? "container" : "page",
      moved: after - before
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!ALLOWED_ORIGINS.has(location.origin)) {
      sendResponse({ ready: false, error: "Origin mismatch" });
      return;
    }

    if (message?.type === "collab-page-ready") {
      sendResponse({
        ready: true,
        origin: location.origin
      });
      return;
    }

    if (message?.type === "collab-page-scroll") {
      if (
        !Number.isFinite(message.x) ||
        !Number.isFinite(message.y) ||
        message.x < 0 || message.x > 1 ||
        message.y < 0 || message.y > 1 ||
        !Number.isFinite(message.deltaX) ||
        !Number.isFinite(message.deltaY) ||
        Math.abs(message.deltaX) > 1.5 ||
        Math.abs(message.deltaY) > 1.5 ||
        (message.deltaX === 0 && message.deltaY === 0)
      ) {
        sendResponse({ status: "failed", error: "Invalid scroll command" });
        return;
      }

      const targetX = Math.min(
        window.innerWidth - 1,
        Math.floor(message.x * window.innerWidth)
      );
      const targetY = Math.min(
        window.innerHeight - 1,
        Math.floor(message.y * window.innerHeight)
      );
      const hitElement = document.elementFromPoint(targetX, targetY);
      if (!hitElement) {
        sendResponse({ status: "failed", error: "No scroll target at pointer" });
        return;
      }

      const xContainer = message.deltaX
        ? getScrollContainer(hitElement, "x", message.deltaX)
        : null;
      const yContainer = message.deltaY
        ? getScrollContainer(hitElement, "y", message.deltaY)
        : null;
      const horizontal = message.deltaX
        ? applyScroll(xContainer, "x", message.deltaX)
        : { target: null, moved: 0 };
      const vertical = message.deltaY
        ? applyScroll(yContainer, "y", message.deltaY)
        : { target: null, moved: 0 };
      const targets = new Set(
        [horizontal.target, vertical.target].filter(Boolean)
      );

      console.info("[Remote Scroll] Command applied", {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        requestedViewportCoordinates: { x: targetX, y: targetY },
        target: Array.from(targets).join("+"),
        movedX: horizontal.moved,
        movedY: vertical.moved
      });
      sendResponse({
        status: "scroll-applied",
        target: Array.from(targets).join("+"),
        movedX: horizontal.moved,
        movedY: vertical.moved
      });
      return;
    }

    if (message?.type === "collab-page-key") {
      const validKey =
        typeof message.key === "string" &&
        message.key.length > 0 &&
        message.key.length <= 8 &&
        (
          Array.from(message.key).length === 1 ||
          [
            "Backspace", "Delete", "Enter", "Tab", "ArrowLeft",
            "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Escape"
          ].includes(message.key)
        );
      if (
        !validKey ||
        !["keydown", "keyup"].includes(message.phase) ||
        typeof message.code !== "string" ||
        message.code.length > 32 ||
        (message.code && !/^[A-Za-z0-9]+$/.test(message.code)) ||
        !["ctrlKey", "altKey", "shiftKey", "metaKey", "repeat"].every(
          (key) => typeof message[key] === "boolean"
        )
      ) {
        sendResponse({ status: "failed", error: "Invalid keyboard command" });
        return;
      }

      const field = remoteInputTarget;
      if (
        !field ||
        document.activeElement !== field ||
        !field.matches(FIELD_SELECTOR) ||
        !getFieldVisibility(field) ||
        field.matches(":disabled") ||
        ("readOnly" in field && field.readOnly)
      ) {
        remoteInputTarget = null;
        sendResponse({
          status: "failed",
          error: "No visible, enabled, editable form field is focused"
        });
        return;
      }

      field.dispatchEvent(new KeyboardEvent(message.phase, {
        key: message.key,
        code: message.code,
        ctrlKey: message.ctrlKey,
        altKey: message.altKey,
        shiftKey: message.shiftKey,
        metaKey: message.metaKey,
        repeat: message.repeat,
        bubbles: true,
        cancelable: true,
        composed: true
      }));
      sendResponse({
        status: "keyboard-event-dispatched",
        fieldType: field.tagName === "INPUT"
          ? (field.getAttribute("type") || "text").toLowerCase()
          : field.tagName.toLowerCase(),
        isTrusted: false,
        fieldValueChanged: false
      });
      return;
    }

    if (message?.type !== "collab-page-click") return;

    const x = message.x;
    const y = message.y;

    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 || x > 1 ||
      y < 0 || y > 1
    ) {
      sendResponse({ status: "failed", error: "Invalid coordinates" });
      return;
    }

    const targetX = Math.min(
      window.innerWidth - 1,
      Math.floor(x * window.innerWidth)
    );
    const targetY = Math.min(
      window.innerHeight - 1,
      Math.floor(y * window.innerHeight)
    );
    const element = document.elementFromPoint(targetX, targetY);
    const elementsAtPoint = document.elementsFromPoint(targetX, targetY);
    const field = getFieldAtPoint(elementsAtPoint, targetX, targetY);
    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY
    };

    console.info("[Remote Click] Coordinates mapped", {
      normalizedX: x,
      normalizedY: y,
      viewportX: targetX,
      viewportY: targetY,
      requestedViewportCoordinates: { x: targetX, y: targetY },
      pageX: targetX + window.scrollX,
      pageY: targetY + window.scrollY,
      viewport
    });

    if (!element) {
      console.info("[Remote Click] No target element identified.");
      sendResponse({
        status: "failed",
        error: "No element at the mapped position",
        x: targetX,
        y: targetY
      });
      return;
    }

    const elementDescription = describeElement(element);
    const interactiveAncestor = element.closest(
      "a[href],button,input:not([type='hidden']),select,textarea,summary," +
      "[role='button'],[role='link'],[role='checkbox'],[role='radio']," +
      "[role='switch'],[role='tab'],[role='menuitem'],[role='option']," +
      "[tabindex]:not([tabindex='-1']),[onclick]"
    );
    const hasInteractiveAncestor = Boolean(
      interactiveAncestor && interactiveAncestor !== element
    );
    const fieldDescription = field
      ? describeField(field, element)
      : null;
    const canFocusField = Boolean(
      field &&
      fieldDescription.hit &&
      !fieldDescription.disabled &&
      !fieldDescription.readOnly &&
      !fieldDescription.hidden &&
      !fieldDescription.covered
    );
    remoteInputTarget = canFocusField ? field : null;
    if (canFocusField) field.focus({ preventScroll: true });

    console.info("[Remote Click] Hit-test diagnostic", {
      viewport: {
        width: viewport.width,
        height: viewport.height
      },
      requestedViewportCoordinates: {
        x: targetX,
        y: targetY
      },
      target: {
        tagName: elementDescription.tagName,
        role: elementDescription.role,
        bounds: elementDescription.bounds
      },
      hasInteractiveAncestor,
      field: fieldDescription
    });

    const commonOptions = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: targetX,
      clientY: targetY,
      button: 0,
      buttons: 1
    };

    element.dispatchEvent(new PointerEvent("pointerdown", {
      ...commonOptions,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true
    }));
    element.dispatchEvent(new MouseEvent("mousedown", commonOptions));
    element.dispatchEvent(new PointerEvent("pointerup", {
      ...commonOptions,
      buttons: 0,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true
    }));
    element.dispatchEvent(new MouseEvent("mouseup", {
      ...commonOptions,
      buttons: 0
    }));

    const clickWasNotCanceled = element.dispatchEvent(new MouseEvent("click", {
      ...commonOptions,
      buttons: 0,
      detail: 1
    }));

    console.info("[Remote Click] Synthetic events dispatched", {
      isTrusted: false,
      clickDefaultPrevented: !clickWasNotCanceled
    });

    sendResponse({
      status: "events-dispatched",
      isTrusted: false,
      clickDefaultPrevented: !clickWasNotCanceled,
      x: targetX,
      y: targetY,
      viewport,
      element: elementDescription,
      field: fieldDescription,
      interactiveAncestor: hasInteractiveAncestor
        ? describeElement(interactiveAncestor)
        : null,
      applicationResponseConfirmed: false
    });
  });
})();
