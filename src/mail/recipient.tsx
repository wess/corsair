import { useEffect, useState } from "react"
import { get } from "../web/lib/api.ts"

export type Contact = { id: string; name: string | null; emails: string[] }

/**
 * A comma-separated recipient field that suggests from the address book.
 *
 * Only the token after the last comma is completed, and choosing a suggestion
 * replaces just that token with the bare address — the send endpoint takes
 * addresses, not display forms.
 */
export const RecipientInput = ({
  id,
  value,
  onChange,
  required,
  placeholder,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  required?: boolean
  placeholder?: string
}) => {
  const [suggestions, setSuggestions] = useState<{ name: string | null; email: string }[]>([])
  const [active, setActive] = useState(0)
  const [open, setOpen] = useState(false)
  const lastToken = value.split(/[,;]/).pop()?.trim() ?? ""

  useEffect(() => {
    if (!open || lastToken.length < 2) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const res = await get<{ data: Contact[] }>(
          `/api/mail/contacts?limit=8&q=${encodeURIComponent(lastToken)}`,
        )
        if (cancelled) return
        const needle = lastToken.toLowerCase()
        const options = res.data.flatMap((c) =>
          c.emails
            .filter(
              (e) =>
                (c.name ?? "").toLowerCase().includes(needle) || e.toLowerCase().includes(needle),
            )
            .map((email) => ({ name: c.name, email })),
        )
        setSuggestions(options.slice(0, 8))
        setActive(0)
      } catch {
        if (!cancelled) setSuggestions([])
      }
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [lastToken, open])

  const choose = (email: string) => {
    const parts = value.split(/[,;]/)
    parts[parts.length - 1] = ` ${email}`
    onChange(`${parts.join(",").replace(/^\s+/, "")}, `)
    setSuggestions([])
  }

  const showing = open && suggestions.length > 0
  return (
    <div className="recipient">
      <input
        id={id}
        required={required}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={showing}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={showing ? `${id}-opt-${active}` : undefined}
        onChange={(e) => {
          onChange(e.target.value)
          setOpen(true)
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (!showing) return
          if (e.key === "ArrowDown") {
            e.preventDefault()
            setActive((i) => (i + 1) % suggestions.length)
          } else if (e.key === "ArrowUp") {
            e.preventDefault()
            setActive((i) => (i - 1 + suggestions.length) % suggestions.length)
          } else if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault()
            choose(suggestions[active]!.email)
          } else if (e.key === "Escape") {
            // Close the list, not the dialog around it.
            e.preventDefault()
            e.stopPropagation()
            setOpen(false)
          }
        }}
      />
      {showing && (
        <div className="recipient-list" id={`${id}-list`} role="listbox">
          {suggestions.map((s, i) => (
            <div
              key={s.email}
              id={`${id}-opt-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className={i === active ? "active" : undefined}
              // mousedown, so the choice lands before the input's blur closes the list
              onMouseDown={(e) => {
                e.preventDefault()
                choose(s.email)
              }}
            >
              {s.name && <span>{s.name}</span>}
              <span className="muted">{s.email}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
