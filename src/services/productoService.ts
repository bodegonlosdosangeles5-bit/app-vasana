import { supabase } from '@/integrations/supabase/client';

export interface Producto {
  id: string;
  lote_code: string; // New field for the actual Lote Number
  name: string;
  batchSize: number; // Historical Production Amount
  stock_actual: number; // Current Available Stock
  status: 'available' | 'incomplete';
  destination: string;
  date?: string;
  type: 'stock' | 'client';
  clientName?: string;
  missingIngredients?: Array<{
    name: string;
    required: number;
    unit: string;
  }>;
  ingredients?: Array<{
    name: string;
    required: number;
    available: number;
    unit: string;
  }>;
  created_at?: string;
}

export class ProductoService {
  // Obtener todos los productos usando consulta directa con RLS
  static async getProductos(): Promise<Producto[]> {
    try {
      // Supabase devuelve como máximo 1000 filas por consulta: con más de 1000
      // productos, los que quedaban fuera "desaparecían" de la app aunque
      // seguían en la base. Se leen por páginas hasta traerlos todos.
      // Se ordena por id (único) para que el paginado sea estable; el orden
      // final por lote se aplica más abajo.
      const PAGE_SIZE = 1000;
      let productos: Array<{
        id: string; lote_code: string | null; name: string; batch_size: number;
        stock_actual: number | null; status: string; destination: string;
        date: string | null; type: string; client_name: string | null;
        created_at: string | null; updated_at: string | null;
      }> = [];
      let error: { message?: string } | null = null;
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data: page, error: pageError } = await supabase
          .from('productos')
          .select(`
            id,
            lote_code,
            name,
            batch_size,
            stock_actual,
            status,
            destination,
            date,
            type,
            client_name,
            created_at,
            updated_at
          `)
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (pageError) { error = pageError; break; }
        productos = productos.concat((page || []) as typeof productos);
        if (!page || page.length < PAGE_SIZE) break;
      }

      if (error) {
        console.error('Error en consulta de productos:', error);
        // Si es un error 403, intentar recargar la sesión
        if (error.message?.includes('403') || error.message?.includes('JWT')) {
          const { data: { session } } = await supabase.auth.getSession();
          if (!session) {
            window.location.href = '/login';
            return [];
          }
        }
        throw error;
      }

      if (!productos || productos.length === 0) {
        return [];
      }

      // Obtener ingredientes faltantes y disponibles en paralelo
      const productoIds = productos.map(p => p.id);
      
      // Con miles de productos, un .in() con todos los ids arma una URL
      // demasiado larga y falla; partirlo en bloques eran ~34 consultas por
      // recarga (mucho consumo en el plan gratuito). Como se cargan todos los
      // productos, se leen las tablas de materias primas completas (son
      // chicas: 1 consulta por cada 1000 filas) y se agrupan por producto.
      const fetchAll = async <T,>(table: 'missing_ingredients' | 'available_ingredients', columns: string): Promise<T[]> => {
        let rows: T[] = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data: page, error: pageError } = await supabase
            .from(table)
            .select(columns)
            .order('id', { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (pageError) {
            console.error(`Error leyendo ${table}:`, pageError);
            break;
          }
          rows = rows.concat((page || []) as T[]);
          if (!page || page.length < PAGE_SIZE) break;
        }
        return rows;
      };

      const productoIdSet = new Set(productoIds);
      const [allMissing, allAvailable] = await Promise.all([
        fetchAll<{ producto_id: string; name: string; required: number; unit: string }>(
          'missing_ingredients', 'producto_id, name, required, unit'),
        fetchAll<{ producto_id: string; name: string; required: number; available: number; unit: string }>(
          'available_ingredients', 'producto_id, name, required, available, unit')
      ]);

      const missingIngredients = allMissing.filter(i => productoIdSet.has(i.producto_id));
      const availableIngredients = allAvailable.filter(i => productoIdSet.has(i.producto_id));

      // Agrupar ingredientes por producto, evitando duplicados
      const missingByProducto = (missingIngredients || []).reduce((acc, ingredient) => {
        if (!acc[ingredient.producto_id]) {
          acc[ingredient.producto_id] = [];
        }
        
        // Verificar si el ingrediente ya existe para evitar duplicados
        const existingIngredient = acc[ingredient.producto_id].find(
          existing => existing.name === ingredient.name
        );
        
        if (!existingIngredient) {
          acc[ingredient.producto_id].push({
            name: ingredient.name,
            required: parseFloat(ingredient.required.toString()),
            unit: ingredient.unit
          });
        } else {
          // Si ya existe, sumar las cantidades requeridas
          existingIngredient.required += parseFloat(ingredient.required.toString());
        }
        
        return acc;
      }, {} as Record<string, Array<{name: string, required: number, unit: string}>>);

      const availableByProducto = (availableIngredients || []).reduce((acc, ingredient) => {
        if (!acc[ingredient.producto_id]) {
          acc[ingredient.producto_id] = [];
        }
        acc[ingredient.producto_id].push({
          name: ingredient.name,
          required: parseFloat(ingredient.required.toString()),
          available: parseFloat(ingredient.available.toString()),
          unit: ingredient.unit
        });
        return acc;
      }, {} as Record<string, Array<{name: string, required: number, available: number, unit: string}>>);

      const mappedProductos = productos.map(producto => ({
        id: producto.id,
        lote_code: producto.lote_code || producto.id, // Correctly typed now
        name: producto.name,
        batchSize: producto.batch_size,
        stock_actual: producto.stock_actual ?? producto.batch_size,
        status: producto.status as 'available' | 'incomplete',
        destination: producto.destination,
        // La columna date es timestamptz: guarda "2026-12-14T00:00:00+00:00".
        // Leída como hora UTC, en Argentina (UTC-3) se mostraba el día anterior
        // y los formularios de edición (input type="date") la veían vacía.
        // Se usa solo la parte de la fecha, que es lo que se cargó.
        date: producto.date ? producto.date.slice(0, 10) : undefined,
        type: producto.type as 'stock' | 'client',
        clientName: producto.client_name || undefined,
        created_at: producto.created_at,
        missingIngredients: missingByProducto[producto.id] || [],
        ingredients: availableByProducto[producto.id] || []
      }));

      // Sort numerically by lote_code ascending
      return mappedProductos.sort((a, b) => Number(a.lote_code) - Number(b.lote_code));
    } catch (error) {
      console.error('Error fetching productos:', error);
      return [];
    }
  }

  // Crear un nuevo producto
  static async createProducto(producto: Omit<Producto, 'id'> & { id?: string }): Promise<Producto | null> {
    try {
      const uniqueId = `P-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
      const loteCode = producto.lote_code || producto.id || `L-${Date.now()}`;
      
      const { data, error } = await supabase
        .from('productos')
        .insert({
          id: uniqueId,
          lote_code: loteCode,
          name: producto.name,
          batch_size: producto.batchSize,
          stock_actual: producto.batchSize, // Initial stock equals production amount
          status: producto.status,
          destination: producto.destination,
          date: producto.date || null,
          type: producto.type,
          client_name: producto.clientName || null,
          // La base nueva no tiene default en created_at: se setea desde la app
          created_at: new Date().toISOString()
        })
        .select()
        .single();

      if (error) {
        console.error('Error de Supabase al crear producto:', error);
        throw error;
      }

      // Insertar ingredientes faltantes si existen
      if (producto.missingIngredients && producto.missingIngredients.length > 0) {
        const missingIngredientsData = producto.missingIngredients.map(ingredient => ({
          producto_id: uniqueId,
          name: ingredient.name,
          required: ingredient.required,
          unit: ingredient.unit
        }));

        await supabase
          .from('missing_ingredients')
          .insert(missingIngredientsData);
      }

      // Insertar ingredientes disponibles si existen
      if (producto.ingredients && producto.ingredients.length > 0) {
        const availableIngredientsData = producto.ingredients.map(ingredient => ({
          producto_id: uniqueId,
          name: ingredient.name,
          required: ingredient.required,
          available: ingredient.available,
          unit: ingredient.unit
        }));

        await supabase
          .from('available_ingredients')
          .insert(availableIngredientsData);
      }

      const result = {
        ...producto,
        id: uniqueId,
        lote_code: loteCode,
        stock_actual: producto.batchSize,
        created_at: data?.created_at || new Date().toISOString()
      };
      
      return result;
    } catch (error) {
      console.error('Error creating producto:', error);
      return null;
    }
  }

  // Actualizar un producto
  static async updateProducto(id: string, updates: Partial<Producto>): Promise<Producto | null> {
    try {
      // 1. Obtener producto actual para lógica inteligente de stock
      const { data: currentProduct, error: fetchError } = await supabase
        .from('productos')
        .select('*')
        .eq('id', id)
        .single();
        
      if (fetchError) {
        console.error('Error fetching current product for update:', fetchError);
        // Continuamos, pero sin lógica de stock inteligente (fallback)
      }

      const currentBatchSize = currentProduct?.batch_size || 0;
      const currentStock = currentProduct?.stock_actual !== undefined ? currentProduct.stock_actual : currentBatchSize;

      let newStock = updates.stock_actual;

      // Si se actualiza el batchSize y NO se especifica stock_actual manualmente,
      // ajustamos el stock proporcionalmente (delta)
      if (updates.batchSize !== undefined && updates.stock_actual === undefined && currentProduct) {
        const delta = updates.batchSize - currentBatchSize;
        newStock = Math.max(0, currentStock + delta);
      }

      const { data, error } = await supabase
        .from('productos')
        .update({
          name: updates.name,
          lote_code: updates.lote_code, // Allow updating lote_code
          batch_size: updates.batchSize,
          stock_actual: newStock !== undefined ? newStock : undefined, // Usar el nuevo stock calculado o el pasado
          status: updates.status,
          destination: updates.destination,
          date: updates.date || null,
          type: updates.type,
          client_name: updates.clientName || null,
          updated_at: new Date().toISOString()
        })
        .eq('id', id)
        .select()
        .single();

      if (error) throw error;

      // Actualizar ingredientes faltantes si se proporcionan
      if (updates.missingIngredients) {
        // Eliminar ingredientes existentes
        await supabase
          .from('missing_ingredients')
          .delete()
          .eq('producto_id', id);

        // Insertar nuevos ingredientes
        if (updates.missingIngredients.length > 0) {
          const missingIngredientsData = updates.missingIngredients.map(ingredient => ({
            producto_id: id,
            name: ingredient.name,
            required: ingredient.required,
            unit: ingredient.unit
          }));

          await supabase
            .from('missing_ingredients')
            .insert(missingIngredientsData);
        }
      }

      return {
        ...updates,
        id: id
      } as Producto;
    } catch (error) {
      console.error('Error updating producto:', error);
      return null;
    }
  }

  // Agregar ingrediente faltante a un producto
  static async addMissingIngredient(productoId: string, ingredient: {
    name: string;
    required: number;
    unit: string;
  }): Promise<boolean> {
    try {
      // Verificar si el ingrediente ya existe para este producto
      const { data: existingIngredient, error: checkError } = await supabase
        .from('missing_ingredients')
        .select('id')
        .eq('producto_id', productoId)
        .eq('name', ingredient.name)
        .single();

      if (checkError && checkError.code !== 'PGRST116') {
        throw checkError;
      }

      // Si ya existe, no agregar duplicado
      if (existingIngredient) {
        console.log(`⚠️ Ingrediente "${ingredient.name}" ya existe para el producto ${productoId}`);
        return true; // Retornar true porque no es un error, solo no se duplicó
      }

      // Si no existe, agregarlo
      const { error } = await supabase
        .from('missing_ingredients')
        .insert({
          producto_id: productoId,
          name: ingredient.name,
          required: ingredient.required,
          unit: ingredient.unit
        });

      if (error) throw error;
      return true;
    } catch (error) {
      console.error('Error adding missing ingredient:', error);
      return false;
    }
  }

  // Eliminar ingrediente faltante de un producto
  static async removeMissingIngredient(productoId: string, ingredientName: string): Promise<boolean> {
    try {
      const { error } = await supabase
        .from('missing_ingredients')
        .delete()
        .eq('producto_id', productoId)
        .eq('name', ingredientName);

      if (error) throw error;
      return true;
    } catch (error) {
      console.error('Error removing missing ingredient:', error);
      return false;
    }
  }

  // Eliminar un producto
  static async deleteProducto(id: string): Promise<boolean> {
    try {
      const { error } = await supabase
        .from('productos')
        .delete()
        .eq('id', id);

      if (error) throw error;

      // Borrar también sus materias primas (la base no lo hace en cascada y
      // quedaban filas huérfanas). Se hace después de borrar el producto para
      // no perder nada si el borrado del producto falla.
      const [missingRes, availableRes] = await Promise.all([
        supabase.from('missing_ingredients').delete().eq('producto_id', id),
        supabase.from('available_ingredients').delete().eq('producto_id', id)
      ]);
      if (missingRes.error) console.error('Error borrando materias primas faltantes del producto:', missingRes.error);
      if (availableRes.error) console.error('Error borrando materias primas disponibles del producto:', availableRes.error);

      return true;
    } catch (error) {
      console.error('Error deleting producto:', error);
      return false;
    }
  }

  // Actualizar automáticamente el estado de productos incompletos sin faltantes
  static async updateIncompleteProductosStatus(): Promise<{ updated: number; productos: Producto[] }> {
    try {
      // Obtener todos los productos con estado incomplete
      const { data: incompleteProductos, error: productosError } = await supabase
        .from('productos')
        .select('id, name, status')
        .eq('status', 'incomplete');

      if (productosError) throw productosError;

      if (!incompleteProductos || incompleteProductos.length === 0) {
        return { updated: 0, productos: [] };
      }

      const productoIds = incompleteProductos.map(p => p.id);
      
      // Obtener ingredientes faltantes para estos productos
      const { data: missingIngredients, error: missingError } = await supabase
        .from('missing_ingredients')
        .select('producto_id')
        .in('producto_id', productoIds);

      if (missingError) throw missingError;

      // Agrupar ingredientes faltantes por producto
      const missingByProducto = (missingIngredients || []).reduce((acc, ingredient) => {
        if (!acc[ingredient.producto_id]) {
          acc[ingredient.producto_id] = [];
        }
        acc[ingredient.producto_id].push(ingredient);
        return acc;
      }, {} as Record<string, Array<{producto_id: string}>>);

      // Encontrar productos incompletos sin ingredientes faltantes
      const productosToUpdate = incompleteProductos.filter(producto => 
        !missingByProducto[producto.id] || missingByProducto[producto.id].length === 0
      );

      console.log(`🔍 Encontrados ${productosToUpdate.length} productos incompletos sin faltantes:`, 
        productosToUpdate.map(p => p.name));

      if (productosToUpdate.length === 0) {
        return { updated: 0, productos: [] };
      }

      // Actualizar el estado de estos productos a 'available'
      const productoIdsToUpdate = productosToUpdate.map(p => p.id);
      
      const { error: updateError } = await supabase
        .from('productos')
        .update({ 
          status: 'available',
          updated_at: new Date().toISOString()
        })
        .in('id', productoIdsToUpdate);

      if (updateError) throw updateError;

      // Obtener los productos actualizados con todos sus datos
      const updatedProductos = await this.getProductos();
      const updatedProductosList = updatedProductos.filter(p => productoIdsToUpdate.includes(p.id));

      return { 
        updated: productosToUpdate.length, 
        productos: updatedProductosList 
      };
    } catch (error) {
      console.error('Error actualizando productos incompletos:', error);
      return { updated: 0, productos: [] };
    }
  }
}
