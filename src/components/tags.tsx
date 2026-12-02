import { For, Show, type JSX } from 'solid-js'
import { tagIcon } from '../lib/tags'
import type { Tag } from '../lib/types'
import { Logo } from './logo'

export function TagChip(props: { tag: Tag }): JSX.Element {
  return (
    <span class="tag-chip" title={props.tag.label}>
      <Logo icon={tagIcon(props.tag)} name={props.tag.label} size="tag" />
      <span class="tag-label">{props.tag.label}</span>
    </span>
  )
}

export function TagList(props: { tags?: Tag[] }): JSX.Element {
  return (
    <Show when={props.tags?.length}>
      <span class="tag-list">
        <For each={props.tags ?? []}>{(tag) => <TagChip tag={tag} />}</For>
      </span>
    </Show>
  )
}
