/**
 * The facet filter's popover is portaled to <body>, outside the trigger's DOM
 * subtree. The outside-click guard therefore has to check BOTH the trigger and
 * the popover -- checking only the trigger dismisses the menu the instant you
 * click an option, because that option lives in the portal and reads as
 * "outside". This regressed once; the test pins the contract.
 */
import { describe, it, expect } from 'vitest';
import { clickIsInside } from '../src/renderer/FacetFilter';

/** A stand-in element whose contains() is true only for its own nodes. */
function fakeEl(...owned: Node[]): { contains(n: Node | null): boolean } {
  const set = new Set(owned);
  return { contains: (n) => !!n && set.has(n) };
}

describe('clickIsInside', () => {
  const optionInPopover = {} as Node;
  const buttonNode = {} as Node;
  const outsideNode = {} as Node;

  const trigger = fakeEl(buttonNode);
  const popover = fakeEl(optionInPopover);

  it('keeps the menu open when an option in the portaled popover is clicked', () => {
    // THE bug: this option lives in the portal, not under the trigger.
    expect(clickIsInside(optionInPopover, trigger, popover)).toBe(true);
  });

  it('keeps the menu open when the trigger itself is clicked', () => {
    expect(clickIsInside(buttonNode, trigger, popover)).toBe(true);
  });

  it('closes the menu when something truly outside is clicked', () => {
    expect(clickIsInside(outsideNode, trigger, popover)).toBe(false);
  });

  it('closes on a null target rather than throwing', () => {
    expect(clickIsInside(null, trigger, popover)).toBe(false);
  });

  it('handles a not-yet-mounted popover (ref still null)', () => {
    expect(clickIsInside(buttonNode, trigger, null)).toBe(true);
    expect(clickIsInside(outsideNode, trigger, null)).toBe(false);
  });
});
