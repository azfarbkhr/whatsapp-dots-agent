(() => {
    let csrf
    const base = '/api/dashboard'

    async function request(path, options = {}) {
        const { method = 'GET', body, signal } = options
        const response = await fetch(path, {
            method,
            credentials: 'same-origin',
            cache: 'no-store',
            signal,
            headers: {
                Accept: 'application/json',
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(method === 'GET' || !csrf ? {} : { 'X-Dashboard-CSRF': csrf }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
        let result
        try {
            result = await response.json()
        } catch {
            throw new Error(response.ok ? 'The service returned an invalid response.' : `Request failed (${response.status}).`)
        }
        if (!response.ok || result?.ok === false) {
            throw new Error(result?.message || result?.error || `Request failed (${response.status}).`)
        }
        return result
    }

    function query(path, parameters, signal) {
        const search = new URLSearchParams()
        for (const [key, value] of Object.entries(parameters || {})) {
            if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
        }
        return request(`${path}${search.size ? '?' + search : ''}`, { signal })
    }

    window.dashboardApi = {
        async bootstrap() {
            const result = await request(base + '/bootstrap')
            csrf = result.csrf
            return result
        },
        get: (path, parameters, signal) => query(base + path, parameters, signal),
        action: (action, body = {}) => request(base + '/action', { method: 'POST', body: { ...body, action } }),
    }
})()
