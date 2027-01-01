({ form }) => ({ ok: typeof form.labour_hours === 'number' && form.labour_hours >= 0 && form.labour_hours <= 24 })
