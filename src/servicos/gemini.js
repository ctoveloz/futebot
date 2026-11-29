import { GoogleGenerativeAI } from '@google/generative-ai';

// Inicializa o Gemini AI
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

/**
 * Função para traduzir texto usando Gemini AI
 */
async function traduzirComGemini(textoIngles) {
    // Sem chave não há o que chamar: a API responderia 403 e só sujaria o log.
    // null = "sem tradução", o mesmo retorno de quando a chamada falha.
    if (!process.env.GEMINI_API_KEY) return null;
    try {
        const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

        const prompt = `Traduza o seguinte texto de inglês para português brasileiro de forma natural e fluente. Mantenha o tom profissional e direto. Não adicione explicações extras, apenas retorne a tradução:

"${textoIngles}"`;

        const result = await model.generateContent(prompt);
        const response = await result.response;
        const traducao = response.text();

        console.log('✅ Texto traduzido com Gemini:', traducao);
        return traducao.trim();
    } catch (error) {
        console.error('❌ Erro ao traduzir com Gemini:', error);
        // Retorna null em caso de erro (para não enviar análise em inglês)
        return null;
    }
}

export { genAI, traduzirComGemini };
