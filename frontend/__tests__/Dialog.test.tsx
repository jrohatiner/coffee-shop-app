import assert from 'node:assert/strict'
import React from 'react'
import { act } from 'react-dom/test-utils'
import Dialog from '../components/ui/Dialog'
import { fireClick, render, TestEvent } from './test-dom'

describe('Dialog component', () => {
  it('renders nothing when closed and renders a single bg-surface-card wrapper without bg-white when open', () => {
    const onOpenChange = jest.fn()
    const { container, rerender, unmount } = render(
      <Dialog
        open={false}
        onOpenChange={onOpenChange}
        aria-labelledby="dialog-title"
        aria-describedby="dialog-desc"
      >
        <h2 id="dialog-title">Confirm Action</h2>
        <p id="dialog-desc">Are you sure?</p>
      </Dialog>
    )

    try {
      assert.equal(container.querySelector('dialog'), null)

      rerender(
        <Dialog
          open={true}
          onOpenChange={onOpenChange}
          aria-labelledby="dialog-title"
          aria-describedby="dialog-desc"
        >
          <h2 id="dialog-title">Confirm Action</h2>
          <p id="dialog-desc">Are you sure?</p>
        </Dialog>
      )

      const dialog = container.querySelector('dialog')
      assert.ok(dialog, 'Expected <dialog> to render when open is true')
      assert.equal(dialog.getAttribute('aria-modal'), 'true')
      assert.equal(dialog.getAttribute('aria-labelledby'), 'dialog-title')
      assert.equal(dialog.getAttribute('aria-describedby'), 'dialog-desc')
      assert.match(dialog.className, /\bw-\[calc\(100vw-2rem\)\]/)
      assert.match(dialog.className, /\bmax-w-md\b/)

      const directDivChildren = dialog.children.filter(
        (child) => child.tagName === 'DIV'
      )
      assert.equal(
        directDivChildren.length,
        1,
        'Expected exactly one direct <div> wrapper inside <dialog>'
      )

      const surfaceCardWrappers = dialog
        .querySelectorAll('div')
        .filter((el) => /\bbg-surface-card\b/.test(el.className))
      assert.equal(
        surfaceCardWrappers.length,
        1,
        'Expected exactly one bg-surface-card wrapper inside <dialog>'
      )

      const wrapper = directDivChildren[0]
      assert.equal(wrapper, surfaceCardWrappers[0])
      assert.match(wrapper.className, /\bbg-surface-card\b/)
      assert.match(wrapper.className, /\bw-full\b/)
      assert.match(wrapper.className, /\bmax-w-md\b/)
      assert.doesNotMatch(wrapper.className, /\bbg-white\b/)

      const allElements = [dialog, ...dialog.querySelectorAll('*')]
      for (const el of allElements) {
        assert.doesNotMatch(
          el.className,
          /\bbg-white\b/,
          'Expected no raw bg-white utility inside Dialog'
        )
      }
    } finally {
      unmount()
    }
  })

  it('dismisses on backdrop click, ignores clicks inside content, and respects closeOnBackdropClick=false', () => {
    const calls: boolean[] = []
    const onOpenChange = (nextOpen: boolean) => {
      calls.push(nextOpen)
    }
    const { container, rerender, unmount } = render(
      <Dialog open={true} onOpenChange={onOpenChange} aria-label="Test dialog">
        <button type="button">Inside Button</button>
      </Dialog>
    )

    try {
      const dialog = container.querySelector('dialog')
      assert.ok(dialog)
      const innerButton = dialog.querySelector('button')
      assert.ok(innerButton)

      // Clicking inside dialog content should not dismiss
      fireClick(innerButton)
      assert.deepEqual(calls, [])

      // Clicking the <dialog> backdrop directly should dismiss
      act(() => {
        dialog.dispatchEvent(
          new TestEvent('click', { bubbles: true, cancelable: true })
        )
      })
      assert.deepEqual(calls, [false])

      // When closeOnBackdropClick is false, backdrop click should not dismiss
      calls.length = 0
      rerender(
        <Dialog
          open={true}
          onOpenChange={onOpenChange}
          closeOnBackdropClick={false}
          aria-label="Test dialog"
        >
          <button type="button">Inside Button</button>
        </Dialog>
      )

      act(() => {
        dialog.dispatchEvent(
          new TestEvent('click', { bubbles: true, cancelable: true })
        )
      })
      assert.deepEqual(calls, [])
    } finally {
      unmount()
    }
  })

  it('dismisses on cancel event by default and suppresses dismissal when closeOnEscape=false', () => {
    const calls: boolean[] = []
    const onOpenChange = (nextOpen: boolean) => {
      calls.push(nextOpen)
    }
    const { container, rerender, unmount } = render(
      <Dialog open={true} onOpenChange={onOpenChange} aria-label="Test dialog">
        <p>Body</p>
      </Dialog>
    )

    try {
      const dialog = container.querySelector('dialog')
      assert.ok(dialog)

      const cancelEvent = new TestEvent('cancel', {
        bubbles: false,
        cancelable: true,
      })
      act(() => {
        dialog.dispatchEvent(cancelEvent)
      })
      assert.equal(cancelEvent.defaultPrevented, true)
      assert.deepEqual(calls, [false])

      calls.length = 0
      rerender(
        <Dialog
          open={true}
          onOpenChange={onOpenChange}
          closeOnEscape={false}
          aria-label="Test dialog"
        >
          <p>Body</p>
        </Dialog>
      )

      const blockedCancelEvent = new TestEvent('cancel', {
        bubbles: false,
        cancelable: true,
      })
      act(() => {
        dialog.dispatchEvent(blockedCancelEvent)
      })
      assert.equal(blockedCancelEvent.defaultPrevented, true)
      assert.deepEqual(calls, [])
    } finally {
      unmount()
    }
  })

  it('restores focus to the previously focused element when closed', () => {
    const onOpenChange = jest.fn()
    const { container, document, rerender, unmount } = render(
      <div>
        <button type="button">Trigger</button>
        <Dialog
          open={false}
          onOpenChange={onOpenChange}
          aria-label="Focus test"
        >
          <button type="button">Dialog Action</button>
        </Dialog>
      </div>
    )

    try {
      const trigger = container.querySelector('button')
      assert.ok(trigger)
      trigger.focus()
      assert.equal(document.activeElement, trigger)

      rerender(
        <div>
          <button type="button">Trigger</button>
          <Dialog
            open={true}
            onOpenChange={onOpenChange}
            aria-label="Focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      const dialog = container.querySelector('dialog')
      assert.ok(dialog)
      const dialogButton = dialog.querySelector('button')
      assert.ok(dialogButton)
      dialogButton.focus()
      assert.equal(document.activeElement, dialogButton)

      rerender(
        <div>
          <button type="button">Trigger</button>
          <Dialog
            open={false}
            onOpenChange={onOpenChange}
            aria-label="Focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      assert.equal(document.activeElement, trigger)
    } finally {
      unmount()
    }
  })

  it('focuses fallbackFocusTarget when the previously focused opener disconnects before close', () => {
    const onOpenChange = jest.fn()
    const { container, document, rerender, unmount } = render(
      <div>
        <button id="opener" type="button">
          Trigger
        </button>
        <button id="fallback" type="button">
          Fallback
        </button>
        <Dialog
          open={false}
          onOpenChange={onOpenChange}
          fallbackFocusTarget="#fallback"
          aria-label="Fallback focus test"
        >
          <button type="button">Dialog Action</button>
        </Dialog>
      </div>
    )

    try {
      const opener = container.querySelector('#opener')
      const fallback = container.querySelector('#fallback')
      assert.ok(opener)
      assert.ok(fallback)
      opener.focus()
      assert.equal(document.activeElement, opener)

      rerender(
        <div>
          <button id="opener" type="button">
            Trigger
          </button>
          <button id="fallback" type="button">
            Fallback
          </button>
          <Dialog
            open={true}
            onOpenChange={onOpenChange}
            fallbackFocusTarget="#fallback"
            aria-label="Fallback focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      const dialog = container.querySelector('dialog')
      assert.ok(dialog)
      const dialogButton = dialog.querySelector('button')
      assert.ok(dialogButton)
      dialogButton.focus()

      // Disconnect the opener and close the dialog simultaneously
      rerender(
        <div>
          {null}
          <button id="fallback" type="button">
            Fallback
          </button>
          <Dialog
            open={false}
            onOpenChange={onOpenChange}
            fallbackFocusTarget="#fallback"
            aria-label="Fallback focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      assert.equal(document.activeElement, fallback)
    } finally {
      unmount()
    }
  })

  it('does not steal focus with fallbackFocusTarget if focus is already on an external connected control', () => {
    const onOpenChange = jest.fn()
    const { container, document, rerender, unmount } = render(
      <div>
        <button id="opener" type="button">
          Trigger
        </button>
        <button id="external" type="button">
          External
        </button>
        <button id="fallback" type="button">
          Fallback
        </button>
        <Dialog
          open={false}
          onOpenChange={onOpenChange}
          fallbackFocusTarget="#fallback"
          aria-label="External focus test"
        >
          <button type="button">Dialog Action</button>
        </Dialog>
      </div>
    )

    try {
      const opener = container.querySelector('#opener')
      const external = container.querySelector('#external')
      assert.ok(opener)
      assert.ok(external)
      opener.focus()

      rerender(
        <div>
          <button id="opener" type="button">
            Trigger
          </button>
          <button id="external" type="button">
            External
          </button>
          <button id="fallback" type="button">
            Fallback
          </button>
          <Dialog
            open={true}
            onOpenChange={onOpenChange}
            fallbackFocusTarget="#fallback"
            aria-label="External focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      external.focus()
      assert.equal(document.activeElement, external)

      rerender(
        <div>
          {null}
          <button id="external" type="button">
            External
          </button>
          <button id="fallback" type="button">
            Fallback
          </button>
          <Dialog
            open={false}
            onOpenChange={onOpenChange}
            fallbackFocusTarget="#fallback"
            aria-label="External focus test"
          >
            <button type="button">Dialog Action</button>
          </Dialog>
        </div>
      )

      assert.equal(document.activeElement, external)
    } finally {
      unmount()
    }
  })
})
