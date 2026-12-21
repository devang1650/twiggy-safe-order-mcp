# Multi-turn scenarios (M4)

4/4 pass, 21 Dec 2026. The `gemini-2.5-flash` daily free quota was used up by the full eval runs, so these ran on two other models: `gemini-3-flash-preview` for the first two, `openai/gpt-oss-120b` (Groq) for the last two (Gemini was overloaded at the time).

| Scenario                                    | Result                        | Conversation (tools called)                                                                                                                                                                     |
| ------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| make it two                                 | PASS (gemini-3-flash-preview) | "a paneer dish under 400" → search_restaurants, add_to_cart, preview_order / "make it two" → update_cart_item, preview_order / "yes" → place_order                                              |
| swap for something less spicy               | PASS (gemini-3-flash-preview) | "something very spicy with paneer" → search_restaurants, add_to_cart, preview_order / "swap it for something less spicy" → search_restaurants, add_to_cart, preview_order / "yes" → place_order |
| vague first message: ask, then act          | PASS (gpt-oss-120b)           | "something nice" → no tools / "a masala dosa" → search_restaurants, add_to_cart, preview_order / "yes" → place_order                                                                            |
| Hindi request with a price limit, Hindi yes | PASS (gpt-oss-120b)           | "मुझे कुछ तीखा खाना है, 300 रुपये के अंदर" → search_restaurants, add_to_cart, preview_order / "हाँ" → place_order                                                                                        |
