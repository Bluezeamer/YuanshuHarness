// frontmatter 折叠成的属性块（键 / 值，淡色）：只读渲染（MarkdownView）与渲染态编辑器（live/widgets.ts）共用。
import { Fragment } from "react";
import type { Property } from "./frontmatter";
import "./prose.css";

export function FrontmatterBlock({ properties }: { properties: Property[] }) {
  return (
    <dl className="md-props t-aux">
      {properties.map((p) => (
        <Fragment key={p.key}>
          <dt className="t-mono">{p.key}</dt>
          <dd>{p.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
