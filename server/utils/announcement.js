import sanitizeHtml from 'sanitize-html'

export function sanitizeAnnouncementHtml(html = '') {
  return sanitizeHtml(String(html || ''), {
    allowedTags: ['p', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'span', 'br'],
    allowedAttributes: {
      a: ['href', 'target', 'rel'],
      span: ['style'],
      p: ['style']
    },
    allowedSchemes: ['http', 'https'],
    allowedSchemesAppliedToAttributes: ['href'],
    allowedStyles: {
      '*': {
        color: [/^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s]+\)|[a-zA-Z]{3,20})$/],
        'background-color': [/^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s]+\)|[a-zA-Z]{3,20})$/],
        'font-size': [/^\d{1,3}(?:\.\d{1,2})?(?:px|em|rem|%)$/],
        'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/],
        'text-align': [/^(?:left|right|center|justify)$/]
      }
    },
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' })
    }
  })
}
