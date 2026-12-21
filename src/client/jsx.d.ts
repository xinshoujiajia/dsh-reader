/**
 * React 19 removed the global JSX namespace, while this project's tsconfig uses the
 * classic `jsxFactory: "h"` transform. Re-expose React's JSX types globally so every
 * .tsx file in the client can use classic JSX without per-file namespace imports.
 */
import type * as React from 'react'

declare global {
  namespace JSX {
    interface Element extends React.JSX.Element {}
    interface ElementClass extends React.JSX.ElementClass {}
    interface ElementAttributesProperty extends React.JSX.ElementAttributesProperty {}
    interface ElementChildrenAttribute extends React.JSX.ElementChildrenAttribute {}
    interface IntrinsicAttributes extends React.JSX.IntrinsicAttributes {}
    interface IntrinsicClassAttributes<T> extends React.JSX.IntrinsicClassAttributes<T> {}
    interface IntrinsicElements extends React.JSX.IntrinsicElements {}
  }
}
